import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { type Prompter, setupRepo } from "../src/board/setup.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-fab-setup-")));
after(() => rmSync(root, { recursive: true, force: true }));
const BIN = resolve(import.meta.dirname, "../bin/agent-fab.ts");

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const author = ["-c", "user.name=t", "-c", "user.email=t@t"];

/** Answers in order; records the questions */
function scripted(...answers: Array<boolean | string>): Prompter & { asked: string[] } {
  const asked: string[] = [];
  const next = (question: string) => {
    asked.push(question);
    if (answers.length === 0) throw new Error(`unexpected question: ${question}`);
    return answers.shift()!;
  };
  return {
    asked,
    confirm: async (question) => next(question) as boolean,
    choose: async (question) => next(question) as never,
  };
}

async function setup(dir: string, options: { yes?: boolean; prompt?: Prompter; interactive?: boolean; stack?: "node" | "python" | "plain"; agent?: string } = {}) {
  const lines: string[] = [];
  const code = await setupRepo({ dir, log: (l) => lines.push(l), interactive: options.interactive ?? Boolean(options.prompt), ...options });
  return { code, out: lines.join("\n") };
}

/** Run `fn` with a PATH that has git and sh but no ruff, or a fake one that reports `findings` or fails */
async function withRuff<T>(findings: number | "broken" | undefined, fn: () => Promise<T>): Promise<T> {
  const bin = mkdtempSync(join(root, "bin-"));
  const gitDir = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
  if (findings !== undefined) {
    const body = findings === "broken" ? "printf 'ruff failed\\n  Cause: bad config\\n' >&2; exit 2" : `echo '${JSON.stringify(Array(findings).fill({}))}'`;
    writeFileSync(join(bin, "ruff"), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, "ruff"), 0o755);
  }
  const before = process.env.PATH;
  process.env.PATH = [bin, gitDir, "/usr/bin", "/bin"].join(":");
  try {
    return await fn();
  } finally {
    process.env.PATH = before;
  }
}

describe("agent-fab init (guided setup)", () => {
  it("creates a repo with a skeleton in an empty directory, shows check.sh and commits .board/", async () => {
    const dir = join(root, "calc");
    const prompt = scripted(true, "python", false, "opencode", true);
    const r = await setup(dir, { prompt });
    assert.equal(r.code, 0, r.out);
    assert.equal(prompt.asked.length, 5);
    assert.match(prompt.asked[0]!, /No git repository/);
    assert.match(prompt.asked[2]!, /Run ruff in the checks/);
    assert.match(prompt.asked[3]!, /Coding agent for this repo's runs/);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, ".board", "config.json"), "utf8")), { agent: "opencode" });
    assert.match(readFileSync(join(dir, "pyproject.toml"), "utf8"), /name = "calc"/);
    assert.ok(existsSync(join(dir, ".board", "workflows", "implement-ticket.dot")));
    assert.match(r.out, /4\. \.board\/check\.sh/);
    assert.match(r.out, /unittest/, "the content of check.sh is shown");
    assert.equal(git(dir, "log", "--format=%s"), "Set up agent-fab\ninit");
    assert.equal(git(dir, "status", "--porcelain"), "");
    assert.equal(git(dir, "branch", "--show-current"), "main");
  });

  it("in an existing repo commits only .board/ and leaves other changes alone", async () => {
    const dir = join(root, "existing");
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.txt"), "hi\n");
    git(dir, "add", "-A");
    git(dir, ...author, "commit", "-qm", "first");
    writeFileSync(join(dir, "a.txt"), "changed\n");
    writeFileSync(join(dir, "b.txt"), "new\n");
    git(dir, "add", "b.txt");
    const prompt = scripted("pi", true);
    const r = await setup(dir, { prompt });
    assert.equal(r.code, 0, r.out);
    assert.match(prompt.asked[1]!, /Commit \.board\//);
    assert.equal(git(dir, "log", "--format=%s"), "Set up agent-fab\nfirst");
    assert.ok(git(dir, "show", "--name-only", "--format=", "HEAD").split("\n").every((f) => f.startsWith(".board/")));
    // a.txt stays changed but unstaged, b.txt stays staged: neither went into the commit
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" }), " M a.txt\nA  b.txt\n");
  });

  it("asks nothing and commits nothing when .board/ is complete already", async () => {
    const dir = join(root, "existing");
    const r = await setup(dir, { prompt: scripted() });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /nothing new in \.board\//);
    assert.match(r.out, /\.board\/config\.json: kept \(exists already, agent pi\)/);
  });

  it("leaves .board/ uncommitted when the person says no", async () => {
    const dir = join(root, "no-commit");
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    git(dir, ...author, "commit", "-q", "--allow-empty", "-m", "first");
    const r = await setup(dir, { prompt: scripted("pi", false) });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /not committed/);
    assert.equal(git(dir, "log", "--format=%s"), "first");
    assert.ok(existsSync(join(dir, ".board", "check.sh")));
  });

  it("commits the files of a directory that is not a repo yet as the first commit", async () => {
    const dir = join(root, "files");
    mkdirSync(dir);
    writeFileSync(join(dir, "package.json"), '{"name":"files","scripts":{"test":"node --test"}}\n');
    const r = await setup(dir, { yes: true });
    assert.equal(r.code, 0, r.out);
    assert.equal(git(dir, "log", "--format=%s"), "Set up agent-fab\ninit");
    assert.match(git(dir, "show", "--name-only", "--format=", "HEAD~1"), /package\.json/);
    assert.match(readFileSync(join(dir, ".board", "check.sh"), "utf8"), /npm test/);
  });

  it("gives a repo without commits its first commit", async () => {
    const dir = join(root, "no-commits");
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    const r = await setup(dir, { yes: true });
    assert.equal(r.code, 0, r.out);
    assert.equal(git(dir, "log", "--format=%s"), "Set up agent-fab\ninit");
  });

  it("--yes with --node: skeleton without questions", async () => {
    const dir = join(root, "node-yes");
    const r = await setup(dir, { yes: true, stack: "node" });
    assert.equal(r.code, 0, r.out);
    assert.match(readFileSync(join(dir, "package.json"), "utf8"), /"test": "node --test"/);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, ".board", "config.json"), "utf8")), { agent: "pi" });
  });

  it("--yes takes the agent of --agent or AGENT_FAB_AGENT, and stops at a broken config.json", async () => {
    const dir = join(root, "agent-yes");
    const r = await setup(dir, { yes: true, agent: "opencode" });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, ".board", "config.json"), "utf8")), { agent: "opencode" });
    assert.equal(git(dir, "show", "--name-only", "--format=", "HEAD", "--", ".board/config.json"), ".board/config.json", "committed with .board/");

    const claudeDir = join(root, "agent-claude");
    const claudeSetup = await setup(claudeDir, { yes: true, agent: "claude" });
    assert.equal(claudeSetup.code, 0, claudeSetup.out);
    assert.deepEqual(JSON.parse(readFileSync(join(claudeDir, ".board", "config.json"), "utf8")), { agent: "claude" });

    writeFileSync(join(dir, ".board", "config.json"), "{ agent: opencode }");
    const broken = await setup(dir, { yes: true });
    assert.equal(broken.code, 1);
    assert.match(broken.out, /config\.json is not valid JSON: .*fix or delete it/);
  });

  it("without a terminal and without --yes: creates no repo", async () => {
    const dir = join(root, "plain-dir");
    mkdirSync(dir);
    const r = await setup(dir, { interactive: false });
    assert.equal(r.code, 1);
    assert.match(r.out, /no git repository/);
    assert.equal(existsSync(join(dir, ".git")), false);
  });

  it("stops without changes when the person does not want a repo", async () => {
    const dir = join(root, "declined");
    const r = await setup(dir, { prompt: scripted(false) });
    assert.equal(r.code, 1);
    assert.equal(existsSync(join(dir, ".git")), false);
  });

  it("the command: agent-fab init --yes --python <dir>", () => {
    const dir = join(root, "cli");
    const r = spawnSync(process.execPath, [BIN, "init", "--yes", "--python", dir], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(existsSync(join(dir, "pyproject.toml")));
    assert.equal(git(dir, "log", "--format=%s"), "Set up agent-fab\ninit");
    const bad = spawnSync(process.execPath, [BIN, "init", "--rust", dir], { encoding: "utf8" });
    assert.equal(bad.status, 2);
  });

  describe("ruff in the checks of a Python project", () => {
    const checkSh = (dir: string) => readFileSync(join(dir, ".board", "check.sh"), "utf8");
    const RUFF = /^ruff check --select E9,F \.$/m;
    /** A prompter that takes every default and records them */
    const recording = () => {
      const asked: Array<[string, boolean]> = [];
      const prompt: Prompter = {
        confirm: async (q, d) => (asked.push([q, d]), d),
        choose: async (_q, _o, d) => d,
      };
      return { prompt, ruff: () => asked.filter(([q]) => /^Run ruff/.test(q)).map(([, d]) => d) };
    };

    it("is proposed when ruff is installed", async () => {
      const dir = join(root, "ruff-yes");
      const p = recording();
      const r = await withRuff(0, () => setup(dir, { prompt: p.prompt, stack: "python" }));
      assert.equal(r.code, 0, r.out);
      assert.deepEqual(p.ruff(), [true]);
      assert.match(checkSh(dir), RUFF);
      assert.match(r.out, /template for python, with ruff/);
      assert.doesNotMatch(r.out, /place\(s\)/);
    });

    it("is not the default when ruff is missing, but can be chosen", async () => {
      const dir = join(root, "ruff-missing");
      const p = recording();
      const r = await withRuff(undefined, () => setup(dir, { prompt: p.prompt, stack: "python" }));
      assert.deepEqual(p.ruff(), [false]);
      assert.doesNotMatch(checkSh(dir), /ruff/);
      assert.match(r.out, /not installed \(brew install ruff/);

      const chosen = join(root, "ruff-chosen");
      const r2 = await withRuff(undefined, () => setup(chosen, { prompt: scripted(true, "python", true, "pi", true) }));
      assert.match(checkSh(chosen), RUFF);
      assert.match(r2.out, /checks fail until ruff is installed/);
    });

    it("--yes takes it only if it is installed", async () => {
      const [a, b] = [join(root, "ruff-a"), join(root, "ruff-b")];
      await withRuff(0, () => setup(a, { yes: true, stack: "python" }));
      await withRuff(undefined, () => setup(b, { yes: true, stack: "python" }));
      assert.match(checkSh(a), RUFF);
      assert.doesNotMatch(checkSh(b), /ruff/);
    });

    it("says what ruff finds in the code there is, and leaves an existing check.sh alone", async () => {
      const dir = join(root, "ruff-found");
      mkdirSync(dir);
      writeFileSync(join(dir, "test_calc.py"), "import os\n");
      const r = await withRuff(3, () => setup(dir, { yes: true }));
      assert.match(r.out, /ruff reports 3 place\(s\)/);
      writeFileSync(join(dir, ".board", "check.sh"), "#!/bin/sh\nexit 0\n");
      const p = recording();
      await withRuff(3, () => setup(dir, { prompt: p.prompt }));
      assert.deepEqual(p.ruff(), [], "not asked again");
      assert.equal(checkSh(dir), "#!/bin/sh\nexit 0\n");
    });

    it("keeps the rules of a project that configures ruff itself", async () => {
      for (const [name, file, text] of [
        ["ruff-own-a", "pyproject.toml", '[project]\nname = "a"\n[tool.ruff.lint]\nignore = ["F401"]\n'],
        ["ruff-own-b", "ruff.toml", 'line-length = 100\n'],
      ] as const) {
        const dir = join(root, name);
        mkdirSync(dir);
        writeFileSync(join(dir, file), text);
        writeFileSync(join(dir, "test_a.py"), "import os\n");
        await withRuff(0, () => setup(dir, { yes: true }));
        assert.match(checkSh(dir), /^# ruff: with the project's own settings\nruff check \.$/m);
      }
    });

    it("says why ruff cannot check the code", async () => {
      const dir = join(root, "ruff-broken");
      mkdirSync(dir);
      writeFileSync(join(dir, "test_a.py"), "x = 1\n");
      const r = await withRuff("broken", () => setup(dir, { yes: true }));
      assert.match(r.out, /could not check the code.*\(ruff check --select E9,F \.\): ruff failed · Cause: bad config/);
    });

    it("with uv counts the ruff the project locks and runs it through uv", async () => {
      const dir = join(root, "ruff-uv");
      mkdirSync(dir);
      writeFileSync(join(dir, "uv.lock"), '[[package]]\nname = "ruff"\n');
      mkdirSync(join(dir, ".venv", "bin"), { recursive: true });
      writeFileSync(join(dir, ".venv", "bin", "ruff"), "#!/bin/sh\necho '[{}]'\n", { mode: 0o755 });
      const r = await withRuff(undefined, () => setup(dir, { yes: true }));
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /reports 1 place\(s\).*\(uv run ruff check --select E9,F \.\)/);
      assert.match(checkSh(dir), /^uv sync --locked\n# ruff: .*\nuv run ruff check --select E9,F \.$/m);
    });

    it("is not asked for other projects", async () => {
      const dir = join(root, "ruff-node");
      const p = recording();
      await withRuff(0, () => setup(dir, { prompt: p.prompt, stack: "node" }));
      assert.deepEqual(p.ruff(), []);
      assert.doesNotMatch(checkSh(dir), /ruff/);
    });
  });
});
