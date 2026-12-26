// srt tools in the home: tool folders, mise/asdf/vite-plus data, and npm dependency trees and
// executables found in home PATH folders.

import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { srtProvider } from "../src/exec/srt.ts";
import {
  cleanupSrtTests,
  liveSettings,
  openSrt,
  runIn,
  sh,
  srtReady,
  tempDir,
  withEnv,
} from "./srt-helpers.ts";

describe("srt tools in the home", () => {
  it("opens the folder of a tool in the home, not a shared folder such as ~/.local, and makes mise/asdf/vite-plus data reachable read-only", async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-tools-");
    const personHome = join(root, "person-home");
    mkdirSync(join(personHome, ".local", "share", "mytool", "bin"), { recursive: true });
    mkdirSync(join(personHome, ".local", "share", "mise", "shims"), { recursive: true });
    mkdirSync(join(personHome, ".local", "share", "mise", "installs", "node"), { recursive: true });
    mkdirSync(join(personHome, ".asdf", "installs", "node"), { recursive: true });
    mkdirSync(join(personHome, ".asdf", "shims"), { recursive: true });
    mkdirSync(join(personHome, ".local", "share", "vite-plus", "bin"), { recursive: true });
    mkdirSync(join(personHome, ".local", "share", "vite-plus", "installs", "node"), { recursive: true });
    writeFileSync(join(personHome, ".local", "secret.txt"), "shared local secret\n");
    writeFileSync(join(personHome, ".local", "share", "mytool", "runtime.txt"), "mytool runtime\n");
    writeFileSync(
      join(personHome, ".local", "share", "mytool", "bin", "node"),
      `#!/bin/sh\ncat '${join(personHome, ".local", "share", "mytool", "runtime.txt")}'\n`,
      { mode: 0o755 },
    );
    writeFileSync(join(personHome, ".local", "share", "mise", "installs", "node", "version.txt"), "from-mise\n");
    writeFileSync(join(personHome, ".local", "share", "mise", "shims", "node"), "#!/bin/sh\ncat \"$XDG_DATA_HOME/mise/installs/node/version.txt\"\n", { mode: 0o755 });
    writeFileSync(join(personHome, ".asdf", "installs", "node", "version.txt"), "from-asdf\n");
    writeFileSync(join(personHome, ".asdf", "shims", "node"), "#!/bin/sh\ncat \"$HOME/.asdf/installs/node/version.txt\"\n", { mode: 0o755 });
    writeFileSync(join(personHome, ".local", "share", "vite-plus", "installs", "node", "version.txt"), "from-vite-plus\n");
    writeFileSync(
      join(personHome, ".local", "share", "vite-plus", "bin", "node"),
      "#!/bin/sh\ncat \"$XDG_DATA_HOME/vite-plus/installs/node/version.txt\"\n",
      { mode: 0o755 },
    );

    const worktree = join(root, "work");
    mkdirSync(worktree);
    const home = join(root, "private-home");
    const tmp = join(root, "private-tmp");
    mkdirSync(home, { recursive: true });
    mkdirSync(tmp, { recursive: true });
    const hostPath = process.env.PATH ?? "";
    await withEnv({ HOME: personHome }, async () => {
      await withEnv({ PATH: `${join(personHome, ".local", "share", "mytool", "bin")}:/usr/bin:/bin:${hostPath}` }, async () => {
        const sandbox = await openSrt({ id: "tools", worktree, home, tmpdir: tmp });
        try {
          const settings = (await liveSettings(sandbox, home))[0]!;
          const allowRead = settings.filesystem.allowRead.map((p) => resolve(p));
          assert.ok(!allowRead.includes(join(personHome, ".local")), "must not open ~/.local");
          assert.ok(!allowRead.includes(join(personHome, ".local", "share")), "must not open ~/.local/share");
          assert.ok(
            allowRead.some((p) => p === join(personHome, ".local", "share", "mytool") || p === join(personHome, ".local", "share", "mytool", "bin", "node")),
            "opens the tool folder",
          );

          const tool = await runIn(sandbox, "node", [], {});
          assert.equal(tool.code, 0, tool.err);
          assert.equal(tool.out, "mytool runtime\n");
          const shared = await sh(sandbox, `cat '${join(personHome, ".local", "secret.txt")}'`);
          assert.notEqual(shared.code, 0);
          assert.equal(shared.out, "");
        } finally {
          await srtProvider.remove({ id: "tools" });
        }
      });

      // mise, asdf and vite-plus find their host data through XDG_DATA_HOME / HOME links, read-only
      for (const [name, pathEntry, expected, writePath] of [
        ["mise", join(personHome, ".local", "share", "mise", "shims"), "from-mise\n", '"$XDG_DATA_HOME/mise/installs/node/version.txt"'],
        ["asdf", join(personHome, ".asdf", "shims"), "from-asdf\n", '"$HOME/.asdf/installs/node/version.txt"'],
        ["vite-plus", join(personHome, ".local", "share", "vite-plus", "bin"), "from-vite-plus\n", '"$XDG_DATA_HOME/vite-plus/installs/node/version.txt"'],
      ] as const) {
        const home2 = join(root, `private-home-${name}`);
        const tmp2 = join(root, `private-tmp-${name}`);
        mkdirSync(home2, { recursive: true });
        mkdirSync(tmp2, { recursive: true });
        await withEnv({ PATH: `${pathEntry}:/usr/bin:/bin:${hostPath}` }, async () => {
          const sandbox = await openSrt({ id: `tools-${name}`, worktree, home: home2, tmpdir: tmp2 });
          try {
            const r = await runIn(sandbox, "node", [], {});
            assert.equal(r.code, 0, r.err);
            assert.equal(r.out, expected);
            const write = await sh(sandbox, `echo changed > ${writePath}`);
            assert.notEqual(write.code, 0, `${name} data in the host home must stay read-only`);
            const read = await sh(sandbox, `cat ${writePath}`);
            assert.equal(read.code, 0, read.err);
            assert.equal(read.out, expected, `${name} data is unchanged on the host`);
          } finally {
            await srtProvider.remove({ id: `tools-${name}` });
          }
        });
      }
    });
  });

  it("opens npm dependency trees and discovers other executables in home PATH folders", async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-home-tools-");
    const personHome = join(root, "person-home");
    const modules = join(personHome, ".local", "lib", "node_modules");
    mkdirSync(join(modules, "pi", "bin"), { recursive: true });
    mkdirSync(join(modules, "pi-dep"), { recursive: true });
    mkdirSync(join(personHome, ".local", "bin"), { recursive: true });
    mkdirSync(join(personHome, ".local", "share", "pnpm", "bin"), { recursive: true });
    writeFileSync(join(personHome, ".local", "secret.txt"), "shared local secret\n");
    writeFileSync(join(modules, "pi-dep", "package.json"), JSON.stringify({ name: "pi-dep", main: "index.js" }));
    writeFileSync(join(modules, "pi-dep", "index.js"), 'module.exports = () => "dep-ok";\n');
    writeFileSync(join(modules, "pi", "package.json"), JSON.stringify({ name: "pi", bin: "bin/pi.js" }));
    writeFileSync(
      join(modules, "pi", "bin", "pi.js"),
      `#!/usr/bin/env node\nconst dep = require("pi-dep");\nprocess.stdout.write("pi:" + dep() + "\\n");\n`,
      { mode: 0o755 },
    );
    symlinkSync(join(modules, "pi", "bin", "pi.js"), join(personHome, ".local", "bin", "pi"));
    writeFileSync(join(personHome, ".local", "share", "pnpm", "bin", "pnpm"), "#!/bin/sh\necho pnpm-ok\n", { mode: 0o755 });

    const worktree = join(root, "work");
    mkdirSync(worktree);
    const home = join(root, "private-home");
    const tmp = join(root, "private-tmp");
    mkdirSync(home, { recursive: true });
    mkdirSync(tmp, { recursive: true });
    const hostPath = process.env.PATH ?? "";
    await withEnv({ HOME: personHome }, async () => {
      await withEnv({ PATH: `${join(personHome, ".local", "bin")}:${join(personHome, ".local", "share", "pnpm", "bin")}:/usr/bin:/bin:${hostPath}` }, async () => {
        const sandbox = await openSrt({ id: "home-tools", worktree, home, tmpdir: tmp });
        try {
          const settings = (await liveSettings(sandbox, home))[0]!;
          const allowRead = settings.filesystem.allowRead.map((p) => resolve(p));
          assert.ok(!allowRead.includes(join(personHome, ".local")), "must not open ~/.local");
          assert.ok(!allowRead.includes(join(personHome, ".local", "share")), "must not open ~/.local/share");
          assert.ok(allowRead.includes(join(personHome, ".local", "lib", "node_modules")), "opens the dependency tree, not just one package");

          const pi = await runIn(sandbox, "pi", [], {});
          assert.equal(pi.code, 0, pi.err);
          assert.equal(pi.out, "pi:dep-ok\n", "hoisted dependency is readable");
          const pnpm = await runIn(sandbox, "pnpm", [], {});
          assert.equal(pnpm.code, 0, pnpm.err);
          assert.equal(pnpm.out, "pnpm-ok\n", "an executable not in the fixed command list runs from home PATH");
          const shared = await sh(sandbox, `cat '${join(personHome, ".local", "secret.txt")}'`);
          assert.notEqual(shared.code, 0);
          assert.equal(shared.out, "");
        } finally {
          await srtProvider.remove({ id: "home-tools" });
        }
      });
    });
  });
});

after(cleanupSrtTests);
