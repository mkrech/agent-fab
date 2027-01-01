// Git filter and merge drivers of a repo with runs in a box: before a run starts the drivers the
// tracked files use must be defined in the repo's own configuration, their definitions go into the
// box, and their programs must be there before the first stage.

import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { RunManager } from "../src/board/manager.ts";
import type { AgentBackend, LlmSessionOptions, RunState } from "../src/engine/types.ts";
import { programOf, repoDriverBlocker } from "../src/exec/git-drivers.ts";
import { type SandboxProvider, sandboxEnvironment } from "../src/exec/sandbox.ts";
import { createTestBox, writeByHand } from "./box.ts";
import { defineLfs, git, makeRepo, tempDir, waitFor, withEnv } from "./helpers.ts";
import { fakeBackend } from "./sandbox-helpers.ts";

const managers: RunManager[] = [];
after(async () => {
  for (const m of managers) await m.shutdown().catch(() => {});
});

const WORKFLOW = `digraph Mini {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="Build {{ goal }}"]
  start -> implement -> exit
}`;

const REPO_FILES = {
  "README.md": "# app\n",
  ".board/workflows/mini.dot": WORKFLOW,
};

function makeRepoWith(files: Record<string, string> = {}): string {
  return makeRepo({ ...REPO_FILES, ...files });
}

/** A git configuration file outside the repo, for GIT_CONFIG_GLOBAL or GIT_CONFIG_SYSTEM */
function gitConfigFile(text: string): string {
  const file = join(tempDir("af-git-config-"), "gitconfig");
  writeFileSync(file, text);
  return file;
}

function manager(repo: string, provider: SandboxProvider, backend: AgentBackend = fakeBackend()): RunManager {
  const m = new RunManager({ repo, backends: [backend], checkModel: async () => {}, sandboxProvider: provider });
  managers.push(m);
  return m;
}

const workflowPath = (repo: string) => join(repo, ".board", "workflows", "mini.dot");
const start = (m: RunManager, title = "Filter") => m.createRun(workflowPath(m.repo), title, { task: title });

async function ended(m: RunManager, state: RunState, status: RunState["status"] = "succeeded"): Promise<void> {
  await waitFor(() => state.status !== "running" && state.status !== "waiting", `run ${state.title} ends`);
  assert.equal(state.status, status, state.error ?? "no error");
  await m.get(state.id)?.finished;
}

function commitFile(repo: string, file: string, text: string): void {
  writeFileSync(join(repo, file), text);
  git(repo, "add", file);
  git(repo, "commit", "-qm", `change ${file}`);
}

/** A repo whose *.txt files are stored in upper case by the filter `upper` */
function makeUpperRepo(): string {
  const repo = makeRepoWith({
    ".board/config.json": JSON.stringify({ sandboxFilters: ["upper"] }),
    ".gitattributes": "*.txt filter=upper\n",
    "a.txt": "hello\n",
  });
  git(repo, "config", "filter.upper.clean", "tr a-z A-Z");
  git(repo, "config", "filter.upper.smudge", "tr A-Z a-z");
  git(repo, "add", "--renormalize", "a.txt");
  git(repo, "commit", "-qm", "store filtered content");
  assert.equal(git(repo, "show", ":a.txt"), "HELLO");
  return repo;
}

describe("git filter and merge drivers in a box", () => {
  it("refuses a repo whose LFS filter is only in the global configuration, with what helps", async () => {
    const repo = makeRepoWith({
      ".gitattributes": "*.bin filter=lfs\n",
      "big.bin": "large file\n",
    });
    const global = gitConfigFile(
      '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n',
    );
    await withEnv({ GIT_CONFIG_GLOBAL: global }, async () => {
      const m = manager(repo, createTestBox());
      const message = await m.sandboxBlocker();
      assert.match(message ?? "", /filter.*"lfs"/);
      assert.match(message ?? "", /big\.bin/);
      assert.match(message ?? "", /git lfs install --local/);
      assert.match(message ?? "", /\.board\/sandbox\/setup\.sh/);
      await assert.rejects(start(m), /filter.*"lfs"[\s\S]*big\.bin[\s\S]*git lfs install --local[\s\S]*\.board\/sandbox\/setup\.sh/);
      assert.equal(m.list().length, 0, "no run started");
      assert.equal(git(repo, "branch", "--list", "run/*"), "", "no branch was made");
    });
  });

  it("fails before the first stage when a driver's program is missing in the box, naming driver and program", async () => {
    const repo = makeRepoWith({
      ".board/config.json": JSON.stringify({ sandboxFilters: ["upper"] }),
      ".gitattributes": "*.txt filter=upper\n",
      "a.txt": "hello\n",
    });
    git(repo, "config", "filter.upper.clean", "missing-upper-program -- %f");
    git(repo, "config", "filter.upper.smudge", "missing-upper-program -- %f");
    let opened = 0;
    const backend = fakeBackend((_options: LlmSessionOptions) => {
      opened++;
      return { text: "done", aborted: false };
    });
    const provider = createTestBox();
    const m = manager(repo, provider, backend);
    const state = await start(m);
    await ended(m, state, "failed");
    assert.match(state.error ?? "", /filter.*"upper"/);
    assert.match(state.error ?? "", /missing-upper-program/);
    assert.match(state.error ?? "", /\.board\/sandbox\/setup\.sh/);
    assert.equal(opened, 0, "no agent stage ran");
    assert.equal(provider.opened.length, 1, "the box is opened once");
    await m.discard(state.id).catch(() => {});
  });

  it("fails before the first stage when a merge driver's program is missing in the box", async () => {
    const repo = makeRepoWith({
      ".board/config.json": JSON.stringify({ sandboxFilters: ["drv"] }),
      ".gitattributes": "a.txt merge=drv\n",
      "a.txt": "base\n",
    });
    git(repo, "config", "merge.drv.driver", "missing-merge-program %O %A %B");
    const backend = fakeBackend(() => {
      throw new Error("the agent must not run");
    });
    const m = manager(repo, createTestBox(), backend);
    const state = await start(m);
    await ended(m, state, "failed");
    assert.match(state.error ?? "", /merge.*"drv"/);
    assert.match(state.error ?? "", /missing-merge-program/);
    await m.discard(state.id).catch(() => {});
  });

  it("copies the used driver's definitions into the box and commits new and unchanged files right", async () => {
    const repo = makeUpperRepo();
    git(repo, "config", "filter.unused.clean", "git-lfs clean -- %f");

    const provider = createTestBox();
    const backend = fakeBackend((options) => {
      // the box got the filter definitions on its own; it also has the unchanged file right
      assert.equal(readFileSync(join(options.cwd, "a.txt"), "utf8"), "hello\n");
      writeFileSync(join(options.cwd, "b.txt"), "world\n");
      return { text: "done", aborted: false };
    });
    const m = manager(repo, provider, backend);
    const state = await start(m);
    await ended(m, state);
    assert.equal(git(repo, "show", `${state.branch}:a.txt`), "HELLO");
    assert.equal(git(repo, "show", `${state.branch}:b.txt`), "WORLD");
    const config = readFileSync(join(provider.work(state.id), ".git", "config"), "utf8");
    assert.match(config, /\[filter "upper"\][\s\S]*tr a-z A-Z[\s\S]*tr A-Z a-z/);
    assert.doesNotMatch(config, /unused/, "a driver no tracked file uses is not copied");

    await m.merge(state.id);
    assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "hello\n");
    assert.equal(readFileSync(join(repo, "b.txt"), "utf8"), "world\n");
    assert.equal(git(repo, "status", "--porcelain"), "");
  });

  it("lets merge=lfs stand when no merge driver is defined, as git does", async () => {
    const repo = makeRepoWith({
      ".gitattributes": "*.bin filter=lfs diff=lfs merge=lfs -text\n",
      "old.bin": "old\n",
    });
    defineLfs(repo);
    const m = manager(repo, createTestBox());
    assert.equal(await m.sandboxBlocker(), undefined);
  });

  it("refuses a merge driver only the global or system configuration defines, and leaves one defined nowhere alone", async () => {
    const repo = makeRepoWith({ ".gitattributes": "*.md merge=drv\n" });
    const provider = createTestBox();
    const m = manager(repo, provider);
    assert.equal(await m.sandboxBlocker(), undefined, "defined nowhere: git's own merge");
    const state = await start(m);
    await ended(m, state);
    assert.doesNotMatch(readFileSync(join(provider.work(state.id), ".git", "config"), "utf8"), /\[merge "drv"\]/, "left alone in the box too");

    for (const scope of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"] as const) {
      await withEnv({ [scope]: gitConfigFile('[merge "drv"]\n\tdriver = merge-drv %O %A %B\n') }, async () => {
        const message = await manager(repo, createTestBox()).sandboxBlocker();
        assert.match(message ?? "", /merge.*"drv"[\s\S]*git config merge\.<name>\.driver/);
        assert.doesNotMatch(message ?? "", /git lfs install/, "that defines no merge driver");
      });
    }
  });

  it("counts a merge driver with an empty command as defined in the repo or outside it", async () => {
    const repo = makeRepoWith({ ".gitattributes": "*.md merge=drv\n" });
    await withEnv({ GIT_CONFIG_GLOBAL: gitConfigFile('[merge "drv"]\n\tdriver =\n') }, async () => {
      assert.match((await repoDriverBlocker(repo, ["HEAD"])) ?? "", /merge.*"drv"/);
    });
    git(repo, "config", "merge.drv.driver", "");
    assert.equal(await repoDriverBlocker(repo, ["HEAD"]), undefined);
  });

  it("refuses a merge driver that has a name but no command, with which git would not merge at all", async () => {
    const repo = makeRepoWith({ ".gitattributes": "*.md merge=drv\n" });
    git(repo, "config", "merge.drv.name", "a driver");
    assert.match((await repoDriverBlocker(repo, ["HEAD"])) ?? "", /merge.*"drv"/);
  });

  it("reads the lines of .gitattributes as git does", async () => {
    // what git says for a file that is not there yet, and what agent-fab takes from the same line
    const cases: [attributes: string, driver: string | undefined][] = [
      ["*.dat filter=drv # big files", undefined],
      ["*.dat foo@x filter=drv", undefined],
      ["!*.dat filter=drv", undefined],
      ["# *.dat filter=drv", undefined],
      ["*.dat -filter", undefined],
      ["[attr]mine foo@x filter=drv\n*.dat mine", undefined],
      ["*.dat filter=a\\b", "a\\b"],
      ['*.dat filter="drv"', '"drv"'],
      ['"*.dat" filter=drv', "drv"],
      ['"new file.dat"\tfilter=drv\r', "drv"],
      ["\uFEFF*.dat filter=drv", "drv"],
      ["*.dat mine\n[attr]mine other\n[attr]other filter=drv", "drv"],
    ];
    for (const [attributes, driver] of cases) {
      const repo = makeRepoWith({ ".gitattributes": `${attributes}\n` });
      assert.equal(git(repo, "check-attr", "filter", "--", "new file.dat").replace("new file.dat: filter: ", "").replace(/^(?:unspecified|unset)$/, ""), driver ?? "", attributes);
      const message = await repoDriverBlocker(repo, ["HEAD"]);
      if (driver === undefined) assert.equal(message, undefined, attributes);
      else assert.ok(message?.includes(`the filter driver "${driver}" (named in .gitattributes)`), `${attributes}: ${message}`);
    }
  });

  it("expands a macro that names itself only once, and a long chain of macros to its end", async () => {
    const chain = Array.from({ length: 30 }, (_, i) => `[attr]m${i} m${i + 1}`).join("\n");
    const repo = makeRepoWith({ ".gitattributes": `[attr]loop ${"loop ".repeat(20)}filter=one\n${chain}\n[attr]m30 filter=two\n*.dat loop\n*.txt m0\n` });
    assert.match((await repoDriverBlocker(repo, ["HEAD"])) ?? "", /"one"[\s\S]*"two"/);
  });

  it("reads each of several .gitattributes files, an empty one too, but none that is a symlink", async () => {
    const repo = makeRepoWith({ ".gitattributes": "", "a/.gitattributes": "*.dat filter=näme\n", "b c/.gitattributes": "*.dat filter=two\n", "x.gitattributes": "*.dat filter=three\n" });
    symlinkSync("../x.gitattributes", join(repo, ".board", ".gitattributes"));
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "a symlink");
    const message = (await repoDriverBlocker(repo, ["HEAD"])) ?? "";
    assert.match(message, /"näme" \(named in a\/\.gitattributes\), the filter driver "two" \(named in b c\/\.gitattributes\)/);
    assert.doesNotMatch(message, /three/);
  });

  it("refuses a filter named only in a subfolder .gitattributes and names that file", async () => {
    const repo = makeRepoWith({ "sub/.gitattributes": "*.dat filter=missing\n" });
    const message = await manager(repo, createTestBox()).sandboxBlocker();
    assert.match(message ?? "", /filter.*"missing" \(named in sub\/\.gitattributes\)/);
  });

  it("ignores a macro defined only in a subfolder .gitattributes, as git does", async () => {
    const repo = makeRepoWith({
      "sub/.gitattributes": "[attr]mine filter=nowhere\n*.dat mine\n",
      "a.txt": "hello\n",
    });
    assert.equal(git(repo, "check-attr", "filter", "--", "sub/a.dat"), "sub/a.dat: filter: unspecified");
    assert.equal(await manager(repo, createTestBox()).sandboxBlocker(), undefined);
  });

  it("starts a usual LFS repo when the machine has no global or system git configuration", async () => {
    const repo = makeRepoWith({
      ".gitattributes": "*.bin filter=lfs diff=lfs merge=lfs -text\n",
      "old.bin": "old\n",
    });
    defineLfs(repo);
    const absent = join(tempDir("af-git-none-"), "absent");
    await withEnv({ GIT_CONFIG_GLOBAL: absent, GIT_CONFIG_SYSTEM: absent }, async () => {
      assert.equal(await manager(repo, createTestBox()).sandboxBlocker(), undefined);
    });
  });

  it("takes filter and merge names from .gitattributes with macros, though no file matches yet", async () => {
    const repo = makeRepoWith({
      ".board/config.json": JSON.stringify({ sandboxFilters: ["caps", "drv"] }),
      ".gitattributes": "[attr]mine filter=caps merge=drv\n*.dat mine\n",
    });
    git(repo, "config", "filter.caps.clean", "tr a-z A-Z");
    git(repo, "config", "filter.caps.smudge", "tr A-Z a-z");
    git(repo, "config", "merge.drv.driver", "cat %O %A %B");
    const provider = createTestBox();
    const backend = fakeBackend((options) => {
      const config = readFileSync(join(options.cwd, ".git", "config"), "utf8");
      assert.match(config, /\[filter "caps"\]/);
      assert.match(config, /\[merge "drv"\]/);
      writeFileSync(join(options.cwd, "first.dat"), "hello\n");
      return { text: "done", aborted: false };
    });
    const m = manager(repo, provider, backend);
    const state = await start(m);
    await ended(m, state);
    assert.equal(git(repo, "show", `${state.branch}:first.dat`), "HELLO");
  });

  it("takes names from a macro defined at the top used in a subfolder .gitattributes, naming that file", async () => {
    const repo = makeRepoWith({
      ".gitattributes": "[attr]mine filter=nowhere merge=nowhere\n",
      "sub/.gitattributes": "*.dat mine\n",
    });
    const message = await manager(repo, createTestBox()).sandboxBlocker();
    assert.match(message ?? "", /filter.*"nowhere"[\s\S]*sub\/\.gitattributes/);
  });

  it("takes filter names from the host's .git/info/attributes", async () => {
    const repo = makeRepoWith();
    writeFileSync(join(repo, ".git", "info", "attributes"), "*.dat filter=nowhere\n");
    const message = await manager(repo, createTestBox()).sandboxBlocker();
    assert.match(message ?? "", /filter.*"nowhere"/);
    assert.match(message ?? "", /\.git\/info\/attributes/);
  });

  it("looks at the branch a run starts from, not at the one checked out", async () => {
    const repo = makeRepoWith();
    git(repo, "checkout", "-q", "-b", "with-lfs");
    writeFileSync(join(repo, "big.bin"), "large file\n");
    git(repo, "add", "big.bin");
    commitFile(repo, ".gitattributes", "*.bin filter=nowhere\n");
    git(repo, "checkout", "-q", "main");
    const m = manager(repo, createTestBox());
    assert.equal(await m.sandboxBlocker(), undefined);
    await assert.rejects(m.createRun(workflowPath(repo), "Base", { task: "Base" }, { base: "with-lfs" }), /filter.*"nowhere"[\s\S]*big\.bin/);
    assert.equal(m.list().length, 0, "no run started");
    await assert.rejects(m.createRun(workflowPath(repo), "Base", { task: "Base" }, { base: "gone" }), /base branch "gone" does not exist/);

    git(repo, "checkout", "-q", "with-lfs");
    const state = await m.createRun(workflowPath(repo), "Main", { task: "Main" }, { base: "main" });
    await ended(m, state);
  });

  it("keeps a definition as long as the run's own files use the driver, and removes it after that", async () => {
    const repo = makeUpperRepo();
    const provider = createTestBox();
    let work = (_cwd: string) => {};
    const m = manager(repo, provider, fakeBackend(({ cwd }) => (work(cwd), { text: "done", aborted: false })));
    const state = await start(m, "Stale");
    await ended(m, state);
    const config = () => readFileSync(join(provider.work(state.id), ".git", "config"), "utf8");

    git(repo, "rm", "-q", ".gitattributes");
    git(repo, "commit", "-qm", "no attributes");
    work = (cwd) => writeFileSync(join(cwd, "new.txt"), "new\n");
    await m.returnRun(state.id, "once more");
    await ended(m, state);
    assert.equal(git(repo, "show", `${state.branch}:new.txt`), "NEW", "the run's branch still has the attribute");

    work = (cwd) => rmSync(join(cwd, ".gitattributes"));
    await m.returnRun(state.id, "without the attribute");
    await ended(m, state);
    assert.match(config(), /\[filter "upper"\]/);
    work = () => {};
    await m.returnRun(state.id, "again");
    await ended(m, state);
    assert.doesNotMatch(config(), /\[filter "upper"\]/);
  });

  it("commits finished work also when the base got a driver the box has no program for", async () => {
    const repo = makeRepoWith({ ".board/config.json": JSON.stringify({ sandboxFilters: ["late"] }) });
    const provider = createTestBox();
    const m = manager(repo, provider);
    const state = await start(m);
    await ended(m, state);
    git(repo, "config", "filter.late.clean", "missing-late-program");
    commitFile(repo, ".gitattributes", "*.md filter=late\n");

    writeByHand(provider, state, "by-hand.txt");
    await m.commitPending(state.id, "by hand");
    assert.equal(provider.opened.length, 2, "the box was opened again");
    assert.equal(git(repo, "show", `${state.branch}:by-hand.txt`), "by hand");

    await m.returnRun(state.id, "more");
    await ended(m, state, "failed");
    assert.match(state.error ?? "", /missing-late-program[\s\S]*discard the run and start it again/);
  });

  it("asks nobody at a gate before a missing program is found", async () => {
    const repo = makeRepoWith({
      ".board/workflows/mini.dot": WORKFLOW.replace("start -> implement -> exit", 'ask [shape=hexagon, label="Go on?"]\n  start -> ask\n  ask -> implement [label="Yes"]\n  implement -> exit'),
      ".board/config.json": JSON.stringify({ sandboxFilters: ["x"] }),
      ".gitattributes": "*.md filter=x\n",
    });
    git(repo, "config", "filter.x.clean", "missing-gate-program");
    const m = manager(repo, createTestBox());
    const state = await start(m);
    await waitFor(() => state.status !== "running");
    assert.equal(state.status, "failed");
    assert.match(state.error ?? "", /missing-gate-program/);
  });

  it("copies what git reads: a bare key is true, and the last of several values counts", async () => {
    const repo = makeRepoWith({
      ".board/config.json": JSON.stringify({ sandboxFilters: ["x"] }),
      ".gitattributes": "*.md filter=x\n",
    });
    const config = join(repo, ".git", "config");
    writeFileSync(config, `${readFileSync(config, "utf8")}[filter "x"]\n\trequired\n\tclean = missing-old-program\n\tclean = cat\n\tsmudge = cat\n`);
    const provider = createTestBox();
    const m = manager(repo, provider);
    const state = await start(m);
    await ended(m, state);
    const inBox = (key: string) => git(provider.work(state.id), "config", "--type=bool-or-str", "--get-all", key);
    assert.equal(inBox("filter.x.required"), "true");
    assert.equal(inBox("filter.x.clean"), "cat");
  });

  it("knows git's built-in merge drivers only in git's own spelling", async () => {
    const global = gitConfigFile('[merge "Union"]\n\tdriver = git-lfs merge-driver\n[merge "union"]\n\tdriver = git-lfs merge-driver\n');
    await withEnv({ GIT_CONFIG_GLOBAL: global }, async () => {
      const builtin = makeRepoWith({ ".gitattributes": "*.md merge=union\n" });
      assert.equal(await manager(builtin, createTestBox()).sandboxBlocker(), undefined);
      const custom = makeRepoWith({ ".gitattributes": "*.md merge=Union\n" });
      assert.match((await manager(custom, createTestBox()).sandboxBlocker()) ?? "", /merge driver "Union"/);
    });
  });

  it("lets a file whose LFS object is not in the box stay a pointer", () => {
    assert.equal(sandboxEnvironment({ home: "/h", tmpdir: "/t" }).GIT_LFS_SKIP_DOWNLOAD_ERRORS, "1");
  });

  it("starts as before a repo without filter or merge attributes, also with built-in merge drivers", async () => {
    const repo = makeRepoWith({
      ".gitattributes": "*.txt merge=text\n*.md merge=binary\n",
      "a.txt": "hello\n",
    });
    const backend = fakeBackend((options) => {
      writeFileSync(join(options.cwd, "new.txt"), "new\n");
      return { text: "done", aborted: false };
    });
    const m = manager(repo, createTestBox(), backend);
    const state = await start(m);
    await ended(m, state);
    await m.merge(state.id);
    assert.equal(readFileSync(join(repo, "new.txt"), "utf8"), "new\n");
    assert.equal(existsSync(join(repo, "a.txt")), true);
  });

  it("reads the program of filter and merge commands, also for git lfs", () => {
    assert.equal(programOf("git-lfs clean -- %f"), "git-lfs");
    assert.equal(programOf("git lfs smudge -- %f"), "git-lfs");
    assert.equal(programOf("FOO=1 'my program' arg"), "my program");
    assert.equal(programOf("/opt/my\\ tools/run %f"), "/opt/my tools/run");
    assert.equal(programOf("cat; true"), "cat");
    assert.equal(programOf("cat|sed s/a/b/"), "cat");
    // only the shell in the box knows these
    for (const command of ["", '"$HOME/bin/f" clean', "~/bin/f", "$(which f)", "(cat)"]) assert.equal(programOf(command), undefined, command);
  });
});
