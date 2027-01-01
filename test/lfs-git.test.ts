// Content of new LFS files comes out of a box with the commits: pointers are read on the host,
// contents stream from the box's LFS folder, only matching SHA-256 and size are stored, and a
// missing or wrong content stops a merge without losing the box.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { after, describe, it } from "node:test";
import { AutoPilot } from "../src/board/auto.ts";
import { RunManager } from "../src/board/manager.ts";
import type { RunState } from "../src/engine/types.ts";
import { type TakeCommitsOptions, describeLfs, missingLfs, takeCommits } from "../src/exec/box-git.ts";
import { DEFAULT_LIMITS } from "../src/exec/sandbox-env.ts";
import type { Sandbox, SandboxRun } from "../src/exec/sandbox.ts";
import { shellQuote } from "../src/workflow/template.ts";
import { type TestBox, createTestBox, writeByHand } from "./box.ts";
import { fakeBackend } from "./sandbox-helpers.ts";
import { defineLfs, git, makeRepo, tempDir, waitFor, withEnv, writeFiles } from "./helpers.ts";

const managers: RunManager[] = [];
after(async () => {
  for (const m of managers) await m.shutdown().catch(() => {});
});

/** A `git-lfs` in a temporary folder that cleans and smudges into the repository's LFS store */
function makeGitLfs(): string {
  const dir = tempDir("af-lfs-bin-");
  const script = join(dir, "git-lfs.cjs");
  writeFileSync(
    script,
    `const { createHash } = require("node:crypto");
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const { dirname, isAbsolute, join, resolve } = require("node:path");
const git = (args) => execFileSync("git", args, { encoding: "utf8", cwd: process.cwd() }).trim();
function storageDir() {
  let configured = "";
  try { configured = git(["config", "--get", "lfs.storage"]); } catch {}
  const gitDir = resolve(process.cwd(), git(["rev-parse", "--git-dir"]));
  if (!configured) return join(gitDir, "lfs");
  return isAbsolute(configured) ? configured : join(gitDir, configured);
}
const objectPath = (oid) => join(storageDir(), "objects", oid.slice(0, 2), oid.slice(2, 4), oid);
const command = process.argv[2];
if (command === "clean") {
  const data = readFileSync(0);
  const text = data.toString("utf8");
  if (text.startsWith("version https://git-lfs.github.com/spec/v1\\n")) {
    process.stdout.write(data);
    process.exit(0);
  }
  const oid = createHash("sha256").update(data).digest("hex");
  const path = objectPath(oid);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
  process.stdout.write(\`version https://git-lfs.github.com/spec/v1\\noid sha256:\${oid}\\nsize \${data.length}\\n\`);
} else if (command === "smudge") {
  const text = readFileSync(0, "utf8");
  const oid = /oid sha256:([0-9a-f]{64})/.exec(text)?.[1];
  if (!oid) { process.stdout.write(text); process.exit(0); }
  const path = objectPath(oid);
  if (!existsSync(path)) {
    if (process.env.GIT_LFS_SKIP_DOWNLOAD_ERRORS) { process.stdout.write(text); process.exit(0); }
    process.stderr.write("smudge filter lfs failed\\n");
    process.exit(1);
  }
  process.stdout.write(readFileSync(path));
} else if (command === "version") {
  console.log("git-lfs/3.8.1 (fake)");
} else if (command === "env") {
  console.log(\`LocalMediaDir=\${join(storageDir(), "objects")}\`);
} else {
  process.stderr.write(\`fake git-lfs: unsupported \${process.argv.slice(2).join(" ")}\\n\`);
  process.exit(1);
}
`,
  );
  writeFileSync(join(dir, "git-lfs"), `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`, { mode: 0o755 });
  return dir;
}

const gitLfs = makeGitLfs();
const withGitLfs = <T>(fn: () => Promise<T>) => withEnv({ PATH: `${gitLfs}${delimiter}${process.env.PATH ?? ""}` }, fn);

function lfsPointer(content: string): { oid: string; text: string } {
  const oid = createHash("sha256").update(content).digest("hex");
  return { oid, text: `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${Buffer.byteLength(content)}\n` };
}

/** Where the LFS store of a repo, on the host or in a box, has this content */
const objectFile = (oid: string, store = ".git/lfs") => join(store, "objects", oid.slice(0, 2), oid.slice(2, 4), oid);

/** The content `git-lfs` finds in the host's repo; undefined without one */
function stored(repo: string, content: string, store?: string): string | undefined {
  const file = join(repo, objectFile(lfsPointer(content).oid, store));
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}

function assertNothingWaits(repo: string, store = ".git/lfs"): void {
  const dir = join(repo, store, "tmp");
  assert.deepEqual(existsSync(dir) ? readdirSync(dir) : [], [], "no temporary file stays");
}

async function setUp(files: Record<string, string> = { "a.txt": "one\n" }, repo = makeRepo(files)) {
  git(repo, "branch", "run/r1");
  const box = createTestBox();
  const run: SandboxRun = { id: "r1", repo, branch: "run/r1", base: "main", prepareHome() {}, limits: DEFAULT_LIMITS };
  const sandbox = await box.open(run);
  const work = box.work("r1");
  const logs: string[] = [];
  const options: TakeCommitsOptions = { baseBranch: "main", log: (line) => logs.push(line) };
  /** Commits in the box, as the run does; returns the commit */
  const commit = (changed: Record<string, string>) => {
    writeFiles(work, changed);
    git(work, "add", "-A");
    git(work, "commit", "-qm", "change");
    return git(work, "rev-parse", "HEAD");
  };
  return { repo, box, sandbox, work, logs, commit, take: (from: Sandbox = sandbox) => takeCommits(from, repo, "run/r1", options) };
}

describe("LFS contents out of a box", () => {
  it("takes the contents of the last commit and of commits in between", async () => {
    const { repo, work, logs, commit, take } = await setUp();
    for (const content of ["first\n", "second, longer\n"]) {
      writeFiles(work, { [objectFile(lfsPointer(content).oid)]: content });
      commit({ "one.bin": lfsPointer(content).text });
    }
    assert.equal(await take(), true);
    assert.equal(git(repo, "rev-parse", "run/r1"), git(work, "rev-parse", "HEAD"));
    assert.equal(stored(repo, "first\n"), "first\n");
    assert.equal(stored(repo, "second, longer\n"), "second, longer\n");
    assert.deepEqual(logs, []);
    assertNothingWaits(repo);
  });

  it("stores under lfs.storage when set", async () => {
    const { repo, work, logs, commit, take } = await setUp();
    git(repo, "config", "lfs.storage", "custom-lfs");
    writeFiles(work, { [objectFile(lfsPointer("custom\n").oid)]: "custom\n" });
    commit({ "one.bin": lfsPointer("custom\n").text });
    await take();
    assert.deepEqual(logs, []);
    assert.equal(stored(repo, "custom\n", ".git/custom-lfs"), "custom\n");
    assert.equal(stored(repo, "custom\n"), undefined);
    assertNothingWaits(repo, ".git/custom-lfs");
  });

  it("starts nothing for LFS in the box without a new pointer, also when the host lacks a content of the base", async () => {
    const { box, logs, commit, take } = await setUp({ "a.txt": "one\n", "old.bin": lfsPointer("old\n").text });
    commit({ "other.txt": "two\n" });
    const before = box.commands.length;
    await take();
    assert.ok(box.commands.length > before);
    assert.deepEqual(box.commands.slice(before).filter(({ command }) => command !== "git"), []);
    assert.deepEqual(logs, []);
  });

  it("does not take a pointer for new that a revert brings back from the base's history", async () => {
    const repo = makeRepo({ "one.bin": lfsPointer("old\n").text });
    writeFiles(repo, { "one.bin": lfsPointer("newer\n").text });
    git(repo, "commit", "-qam", "newer");
    const { logs, commit, take } = await setUp({}, repo);
    commit({ "one.bin": lfsPointer("old\n").text });
    await take();
    assert.deepEqual(logs, []);
    assert.deepEqual(await missingLfs(repo, "run/r1", "main"), []);
  });

  it("compares with the base branch, not with a tag of the same name", async () => {
    const { repo, commit, take } = await setUp();
    commit({ "one.bin": lfsPointer("missing\n").text });
    await take();
    git(repo, "tag", "main", "run/r1");
    assert.deepEqual((await missingLfs(repo, "run/r1", "main")).map(({ files }) => files), [["one.bin"]]);
  });

  const content = "expected content\n";
  const wrong: { what: string; inBox?: string; why: RegExp }[] = [
    { what: "missing", why: /missing in the box/ },
    { what: "of a wrong hash", inBox: "expected contenX\n", why: /SHA-256/ },
    { what: "too short", inBox: "short", why: /has 5 bytes, not the 17 bytes/ },
    { what: "too long", inBox: `${content}more\n`, why: /larger than the 17 bytes/ },
  ];
  for (const { what, inBox, why } of wrong) {
    it(`takes the commits, but not a content that is ${what}, and names all its files`, async () => {
      const { repo, work, logs, commit, take } = await setUp();
      const { oid, text } = lfsPointer(content);
      if (inBox !== undefined) writeFiles(work, { [objectFile(oid)]: inBox });
      const tip = commit({ "a.bin": text, "dir/b.bin": text });
      await take();
      assert.equal(git(repo, "rev-parse", "run/r1"), tip);
      assert.equal(stored(repo, content), undefined);
      assert.equal(logs.length, 1);
      assert.match(logs[0]!, /a\.bin, dir\/b\.bin \(/);
      assert.match(logs[0]!, why);
      assertNothingWaits(repo);
    });
  }

  it("does not wait for a pipe the run put in the place of a content", async () => {
    const { work, logs, commit, take } = await setUp();
    const { oid, text } = lfsPointer(content);
    writeFiles(work, { [objectFile(oid)]: "" });
    rmSync(join(work, objectFile(oid)));
    execFileSync("mkfifo", [join(work, objectFile(oid))]);
    commit({ "pipe.bin": text });
    await take();
    assert.match(logs.join("\n"), /pipe\.bin \(its content is missing/);
  });

  it("takes the commits when the box stops halfway through a content", async () => {
    const { repo, sandbox, work, logs, commit, take } = await setUp();
    writeFiles(work, { [objectFile(lfsPointer(content).oid)]: content });
    const tip = commit({ "one.bin": lfsPointer(content).text });
    let reading = false;
    const slow: Sandbox = {
      ...sandbox,
      spawn(command, args, options) {
        if (command === "git") return sandbox.spawn(command, args, options);
        reading = true;
        return sandbox.spawn("sh", ["-c", "printf expected; exec sleep 60"], options);
      },
    };
    const taking = take(slow);
    await waitFor(() => reading, "the content is read");
    await sandbox.stopAll!();
    assert.equal(await taking, true);
    assert.equal(git(repo, "rev-parse", "run/r1"), tip);
    assert.match(logs.join("\n"), /one\.bin \(its content could not leave the box/);
    assertNothingWaits(repo);
  });

  it("refuses a content larger than the free disk, with both numbers", async () => {
    const { repo, box, logs, commit, take } = await setUp();
    const huge = "99999999999999999999";
    commit({ "huge.bin": lfsPointer(content).text.replace(/size \d+/, `size ${huge}`) });
    await take();
    assert.match(logs.join("\n"), new RegExp(`huge\\.bin \\(its content has ${huge} bytes.*only \\d+ bytes free`));
    assert.ok(box.commands.every(({ command }) => command === "git"), "it was not read");
    assertNothingWaits(repo);
  });

  it("keeps the message short for very many files", () => {
    const files = Array.from({ length: 1000 }, (_, i) => `${i}.bin`);
    assert.match(describeLfs([{ files, reason: "missing" }]), /^0\.bin, .*19\.bin, 980 more \(missing\)$/);
  });
});

const WORKFLOW = `digraph Mini {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="Build {{ goal }}"]
  start -> implement -> exit
}`;

const VERSIONS_WORKFLOW = `digraph Versions {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  first [prompt="first", version=true]
  second [prompt="second"]
  start -> first -> second -> exit
}`;

const TICKET_WORKFLOW = `digraph ImplementTicket {
  graph [goal="{{ inputs.ticket }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="{{ goal }}"]
  start -> implement -> exit
}`;

const TICKET = "# 01: Add\n\n**Status:** ready-for-agent\n\n- [ ] works\n";
const RESOLVED = "# 01: Add\n\n**Status:** resolved\n\n- [x] works\n";

/** A repo as `git lfs track` and `git lfs install --local` leave it, with one LFS file */
function lfsRepo(): string {
  const repo = makeRepo({
    ".gitattributes": "*.bin filter=lfs diff=lfs merge=lfs -text\n",
    ".board/workflows/mini.dot": WORKFLOW,
    ".board/workflows/versions.dot": VERSIONS_WORKFLOW,
    ".board/workflows/implement-ticket.dot": TICKET_WORKFLOW,
    ".scratch/feat/issues/01-add.md": TICKET,
  });
  defineLfs(repo);
  writeFiles(repo, { "old.bin": "old content\n" });
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "an LFS file");
  return repo;
}

function start(repo: string, work: (cwd: string, node: string) => void): { m: RunManager; box: TestBox } {
  const box = createTestBox();
  const backend = fakeBackend((options) => {
    work(options.cwd, options.nodeId);
    return { text: "done", aborted: false };
  });
  const m = new RunManager({ repo, backends: [backend], checkModel: async () => {}, sandboxProvider: box });
  managers.push(m);
  return { m, box };
}

async function runToEnd(m: RunManager, repo: string, workflow = "mini"): Promise<RunState> {
  const state = await m.createRun(join(repo, ".board", "workflows", `${workflow}.dot`), "LFS", { task: "LFS" });
  await waitFor(() => state.status !== "running" && state.status !== "waiting", "the run ends");
  assert.equal(state.status, "succeeded", state.error);
  await m.get(state.id)?.finished;
  return state;
}

/** Runs a pass over the ticket until it ends */
async function passToEnd(m: RunManager) {
  const pilot = new AutoPilot(m);
  m.subscribe(() => pilot.poke());
  const { id } = await pilot.start("feat");
  await waitFor(() => pilot.get(id)?.status !== "running", "the pass ends");
  return { pilot, pass: pilot.get(id)! };
}

describe("LFS contents before a merge", () => {
  const changeAndAdd = (cwd: string) => writeFiles(cwd, { "old.bin": "changed content\n", "new.bin": "new content\n", ".scratch/feat/issues/01-add.md": RESOLVED });
  const assertMerged = (repo: string) => {
    for (const [file, content] of [["old.bin", "changed content\n"], ["new.bin", "new content\n"]] as const) {
      assert.equal(readFileSync(join(repo, file), "utf8"), content);
      assert.equal(git(repo, "show", `main:${file}`), lfsPointer(content).text.trim(), "git has only the pointer");
      assert.equal(stored(repo, content), content);
    }
    assert.equal(git(repo, "status", "--porcelain", "--", "*.bin"), "");
  };

  it("m puts added and changed files into main with their content, and removes the box", () =>
    withGitLfs(async () => {
      const repo = lfsRepo();
      const { m, box } = start(repo, changeAndAdd);
      const state = await runToEnd(m, repo);
      await m.merge(state.id);
      assertMerged(repo);
      assert.equal(existsSync(box.work(state.id)), false);
    }));

  it("commits the first LFS file as a pointer when only .gitattributes names the filter yet", () =>
    withGitLfs(async () => {
      const repo = makeRepo({
        ".gitattributes": "*.bin filter=lfs diff=lfs merge=lfs -text\n",
        ".board/workflows/mini.dot": WORKFLOW,
      });
      defineLfs(repo);
      const { m } = start(repo, (cwd) => writeFiles(cwd, { "first.bin": "first content\n" }));
      const state = await runToEnd(m, repo);
      assert.equal(git(repo, "show", `${state.branch}:first.bin`), lfsPointer("first content\n").text.trim());
      await m.merge(state.id);
      assert.equal(readFileSync(join(repo, "first.bin"), "utf8"), "first content\n");
      assert.equal(stored(repo, "first content\n"), "first content\n");
      assert.equal(git(repo, "status", "--porcelain"), "");
    }));

  it("so does a pass of the autopilot, which merges without a checkout", () =>
    withGitLfs(async () => {
      const repo = lfsRepo();
      const { m, box } = start(repo, changeAndAdd);
      const { pilot, pass } = await passToEnd(m);
      assert.equal(pass.status, "finished", pass.reason);
      assert.equal(box.removed.length, 1);
      await pilot.merge(pass.id);
      assertMerged(repo);
    }));

  /** A run that commits the pointer of a content that is not in its box, or is another there */
  const losing = (inBox?: string) => (cwd: string) =>
    writeFiles(cwd, {
      "new.bin": lfsPointer("needed content\n").text,
      ".scratch/feat/issues/01-add.md": RESOLVED,
      ...(inBox === undefined ? {} : { [objectFile(lfsPointer("needed content\n").oid)]: inBox }),
    });

  for (const [what, inBox] of [["missing"], ["of a wrong hash", "needed contenX\n"], ["of a wrong size", "short"]] as const) {
    it(`m changes nothing and keeps the box when a content is ${what}; the run can be discarded`, () =>
      withGitLfs(async () => {
        const repo = lfsRepo();
        const { m, box } = start(repo, losing(inBox));
        const before = git(repo, "rev-parse", "main");
        const state = await runToEnd(m, repo);
        assert.match(m.get(state.id)!.log.map(({ text }) => text).join("\n"), /new\.bin \(its content/);
        await assert.rejects(m.merge(state.id), /new\.bin \(its content[\s\S]*Nothing was merged and the box is kept/);
        assert.equal(git(repo, "rev-parse", "main"), before);
        assert.equal(git(repo, "status", "--porcelain"), "");
        assert.equal(existsSync(box.work(state.id)), true);
        assert.notEqual(git(repo, "branch", "--list", state.branch), "");
        await m.discard(state.id);
        assert.equal(existsSync(box.work(state.id)), false);
      }));
  }

  it("a pass stops there, too, and keeps the box", () =>
    withGitLfs(async () => {
      const repo = lfsRepo();
      const { m, box } = start(repo, losing());
      const before = git(repo, "rev-parse", "main");
      const { pass } = await passToEnd(m);
      assert.equal(pass.status, "halted");
      assert.match(pass.reason ?? "", /new\.bin \(its content is missing/);
      assert.equal(git(repo, "rev-parse", "main"), before);
      assert.equal(git(repo, "rev-parse", pass.branch), before);
      assert.equal(existsSync(box.work(pass.current!)), true);
      assert.deepEqual(box.removed, []);
    }));

  it("m merges once the content is put right in the box as the message says, without a new commit", () =>
    withGitLfs(async () => {
      const repo = lfsRepo();
      const { m, box } = start(repo, losing());
      const state = await runToEnd(m, repo);
      await assert.rejects(m.merge(state.id), /git add/);
      const tip = git(repo, "rev-parse", state.branch);
      writeByHand(box, state, "new.bin", "needed content\n");
      git(box.work(state.id), "add", "new.bin");
      await m.merge(state.id);
      assert.equal(git(repo, "rev-parse", "main^2"), tip);
      assert.equal(readFileSync(join(repo, "new.bin"), "utf8"), "needed content\n");
    }));

  it("m merges without the box when the host got the content in another way", () =>
    withGitLfs(async () => {
      const repo = lfsRepo();
      const { m, box } = start(repo, losing());
      const state = await runToEnd(m, repo);
      writeFiles(repo, { [objectFile(lfsPointer("needed content\n").oid)]: "needed content\n" });
      const opened = box.opened.length;
      await m.merge(state.id);
      assert.equal(box.opened.length, opened);
      assert.equal(readFileSync(join(repo, "new.bin"), "utf8"), "needed content\n");
    }));

  it("m refuses when the box that had the content is gone", () =>
    withGitLfs(async () => {
      const repo = lfsRepo();
      const { m, box } = start(repo, losing());
      const before = git(repo, "rev-parse", "main");
      const state = await runToEnd(m, repo);
      box.lose(state.id);
      await assert.rejects(m.merge(state.id), /new\.bin \(its content was only in the run's box, which is gone\)/);
      assert.equal(git(repo, "rev-parse", "main"), before);
    }));

  it("m merges a published version whatever the work after it lacks", () =>
    withGitLfs(async () => {
      const repo = lfsRepo();
      const { m } = start(repo, (cwd, node) => {
        if (node === "first") writeFiles(cwd, { "good.bin": "good content\n" });
        else losing()(cwd);
      });
      const state = await runToEnd(m, repo, "versions");
      assert.equal(state.versions?.length, 1);
      await m.merge(state.id);
      assert.equal(readFileSync(join(repo, "good.bin"), "utf8"), "good content\n");
      assert.equal(existsSync(join(repo, "new.bin")), false);
    }));
});
