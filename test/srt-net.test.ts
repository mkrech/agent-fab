// srt network rules: no allowed hosts and no connection to a host server, and Unix sockets only in
// the run's temporary folder on macOS and nowhere on Linux.

import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { type AddressInfo, createServer as createNetServer, type Server } from "node:net";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { srtProvider } from "../src/exec/srt.ts";
import {
  cleanupSrtTests,
  liveSettings,
  makeRunFixture,
  openFixture,
  runIn,
  srtReady,
  tempDir,
  withEnv,
} from "./srt-helpers.ts";

describe("srt network and Unix sockets", () => {
  it("keeps the network closed altogether: no allowed domains and no connection to a host server", async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-network-");
    const personHome = join(root, "person-home");
    mkdirSync(personHome, { recursive: true });
    const fixture = makeRunFixture(personHome);
    let connections = 0;
    const server = createNetServer((socket) => {
      connections++;
      socket.destroy();
    });
    await new Promise<void>((resolveListen, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolveListen());
    });
    const port = (server.address() as AddressInfo).port;
    try {
      await withEnv({ HOME: personHome }, async () => {
        const sandbox = await openFixture(fixture);
        try {
          const settings = (await liveSettings(sandbox, fixture.home))[0]!;
          assert.deepEqual(settings.network.allowedDomains, [], "no host is allowed");
          assert.deepEqual(settings.network.deniedDomains, []);
          assert.equal(settings.network.allowLocalBinding, undefined);
          assert.equal(settings.network.allowLocalPorts, undefined);
          const script = `
            const net = require("node:net");
            const s = net.connect(${port}, "127.0.0.1");
            const done = (why) => { process.stdout.write(why); process.exit(0); };
            s.on("connect", () => done("connected"));
            s.on("error", (e) => done("error:" + e.code));
            setTimeout(() => done("blocked"), 1500);
          `;
          const result = await runIn(sandbox, process.execPath, ["-e", script]);
          assert.equal(result.code, 0, result.err);
          assert.notEqual(result.out, "connected", "a sandbox process must not reach a host TCP server");
          assert.match(result.out, /^(?:error:|blocked)/);
          assert.equal(connections, 0, "the host server received no connection");
        } finally {
          await srtProvider.remove({ id: fixture.id });
        }
      });
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  it("allows Unix sockets only in the run's temporary folder on macOS, and nowhere on Linux", async (t) => {
    if (!(await srtReady(t))) return;
    const root = tempDir("agent-fab-srt-sock-");
    const personHome = join(root, "person-home");
    mkdirSync(personHome, { recursive: true });
    const fixture = makeRunFixture(personHome);
    const servers: Server[] = [];
    const sockets = new Set<import("node:net").Socket>();
    const listen = (path: string): Promise<Server> =>
      new Promise((resolveListen, reject) => {
        const server = createNetServer((socket) => {
          sockets.add(socket);
          socket.once("close", () => sockets.delete(socket));
          socket.end("pong");
        });
        servers.push(server);
        server.once("error", reject);
        server.listen(path, () => resolveListen(server));
      });
    const connectScript = `
      const net = require("node:net");
      const path = process.argv[1];
      const s = net.connect(path);
      const done = (why) => { process.stdout.write(why); process.exit(0); };
      s.on("connect", () => { s.on("data", (d) => done("connected:" + d)); s.write("ping"); });
      s.on("error", (e) => done("error:" + e.code));
      setTimeout(() => done("timeout"), 3000);
    `;
    try {
      await withEnv({ HOME: personHome }, async () => {
        const sandbox = await openFixture(fixture);
        try {
          const insideSocket = join(fixture.tmpdir, "inside.sock");
          const outsideSocket = join(root, "outside.sock");
          await listen(insideSocket);
          await listen(outsideSocket);
          const inside = await runIn(sandbox, process.execPath, ["-e", connectScript, insideSocket]);
          const outside = await runIn(sandbox, process.execPath, ["-e", connectScript, outsideSocket]);
          assert.equal(inside.code, 0, inside.err);
          assert.equal(outside.code, 0, outside.err);
          if (process.platform === "darwin") {
            assert.equal(inside.out, "connected:pong", "a socket in the run's TMPDIR works on macOS");
          } else {
            assert.match(inside.out, /^error:/, "Linux allows no Unix sockets at all");
          }
          assert.match(outside.out, /^error:/, "a socket outside the run's TMPDIR is closed");
        } finally {
          await srtProvider.remove({ id: fixture.id });
        }
      });
    } finally {
      for (const socket of sockets) socket.destroy();
      for (const server of servers) {
        await new Promise<void>((done) => server.close(() => done()));
      }
    }
  });
});

after(cleanupSrtTests);
