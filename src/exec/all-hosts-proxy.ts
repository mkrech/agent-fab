// A small local HTTP CONNECT / SOCKS5 proxy that forwards every destination, used under srt when
// .board/config.json names "*" in sandboxHosts: srt's own allowlist has no "allow all" entry, so
// srt is told to use external proxies on this port and its own network rules pass every host
// through it. srt still enforces the filesystem rules; the network is open on purpose.
//
// Requests come from sandboxed processes, so no bad target may throw out of a handler and take the
// daemon and its other runs down: bad ports, hosts and connection errors become HTTP 400/502 or a
// SOCKS5 failure reply, and the proxy stays up for the next request.

import { createServer as createHttpServer, request as httpRequest, type ServerResponse } from "node:http";
import { connect as netConnect, createServer as createNetServer, type Socket } from "node:net";

export interface AllowAllProxy {
  /** The localhost port both HTTP and SOCKS5 listen on */
  port: number;
  /** Ends the proxy and closes its connections */
  close(): Promise<void>;
}

interface WritableClient {
  readonly destroyed: boolean;
  end(data: string): unknown;
  destroy(): unknown;
}

const SOCKS_FAILURE = Buffer.from([5, 1, 0, 1, 0, 0, 0, 0, 0, 0]);

function parsePort(value: string): number | undefined {
  if (!/^[1-9][0-9]{0,4}$/.test(value)) return undefined;
  const port = Number(value);
  return port >= 1 && port <= 65535 ? port : undefined;
}

/** Parse a CONNECT authority (`host:port`, `[v6]:port`) and validate the port; undefined if bad */
function parseAuthority(authority: string, defaultPort: number): { host: string; port: number } | undefined {
  const trimmed = authority.trim();
  if (trimmed === "") return undefined;
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    if (close === -1) return undefined;
    const host = trimmed.slice(1, close);
    const rest = trimmed.slice(close + 1);
    if (rest === "") return host ? { host, port: defaultPort } : undefined;
    if (!rest.startsWith(":")) return undefined;
    const port = parsePort(rest.slice(1));
    return host && port !== undefined ? { host, port } : undefined;
  }
  const colon = trimmed.lastIndexOf(":");
  if (colon !== -1) {
    const host = trimmed.slice(0, colon);
    const port = parsePort(trimmed.slice(colon + 1));
    return host !== "" && port !== undefined ? { host, port } : undefined;
  }
  return { host: trimmed, port: defaultPort };
}

function stripProxyHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === "proxy-connection" || lower === "proxy-authorization" || lower === "proxy-authenticate") continue;
    out[key] = value;
  }
  return out;
}

function ipv6FromBytes(bytes: Buffer): string {
  const parts: string[] = [];
  for (let i = 0; i < 16; i += 2) parts.push(bytes.readUInt16BE(i).toString(16));
  return parts.join(":");
}

function sendHttpError(client: WritableClient, status: number, reason: string, message: string): void {
  if (client.destroyed) return;
  try {
    client.end(
      `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`,
    );
  } catch {
    try {
      client.destroy();
    } catch {
      // already gone
    }
  }
}

function respondError(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent || res.destroyed) {
    res.destroy();
    return;
  }
  try {
    res.writeHead(status, { "Content-Type": "text/plain", Connection: "close" });
    res.end(`${message}\n`);
  } catch {
    res.destroy();
  }
}

/** A TCP forwarding proxy that speaks HTTP (CONNECT and plain requests) and SOCKS5 on one port */
export function startAllowAllProxy(): Promise<AllowAllProxy> {
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
  };

  const httpServer = createHttpServer();
  httpServer.on("request", (req, res) => {
    try {
      let url: URL;
      try {
        url = new URL(req.url ?? "");
      } catch {
        respondError(res, 400, "bad proxy request");
        return;
      }
      if (url.protocol !== "http:") {
        respondError(res, 400, "only plain http requests and CONNECT are supported");
        return;
      }
      // URL.hostname keeps the brackets of an IPv6 literal ([::1]); http.request wants them bare.
      const host = url.hostname.replace(/^\[|\]$/g, "");
      const port = url.port ? Number(url.port) : 80;
      if (host === "" || host.includes("\0") || !Number.isInteger(port) || port < 1 || port > 65535) {
        respondError(res, 400, "bad destination host or port");
        return;
      }
      let upstream: ReturnType<typeof httpRequest>;
      try {
        upstream = httpRequest(
          {
            host,
            port,
            method: req.method,
            path: `${url.pathname}${url.search}`,
            headers: { ...stripProxyHeaders(req.headers), host: url.host },
          },
          (upstreamRes) => {
            try {
              res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
              upstreamRes.pipe(res);
            } catch {
              respondError(res, 502, "upstream response failed");
            }
          },
        );
      } catch {
        respondError(res, 400, "bad proxy request");
        return;
      }
      upstream.on("socket", (socket) => track(socket as unknown as Socket));
      upstream.on("error", () => respondError(res, 502, "upstream request failed"));
      try {
        req.pipe(upstream);
      } catch {
        upstream.destroy();
        respondError(res, 502, "upstream request failed");
      }
    } catch {
      respondError(res, 502, "proxy request failed");
    }
  });
  httpServer.on("connect", (req, clientSocket, head) => {
    track(clientSocket as unknown as Socket);
    try {
      const parsed = parseAuthority(req.url ?? "", 443);
      if (!parsed) {
        sendHttpError(clientSocket, 400, "Bad Request", "bad CONNECT target or port\n");
        return;
      }
      const { host, port } = parsed;
      let established = false;
      let target: Socket;
      try {
        target = netConnect({ host, port }, () => {
          if ((clientSocket as unknown as WritableClient).destroyed) {
            target.destroy();
            return;
          }
          established = true;
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length > 0) target.write(head);
          target.pipe(clientSocket);
          clientSocket.pipe(target);
        });
      } catch {
        sendHttpError(clientSocket, 502, "Bad Gateway", "could not connect\n");
        return;
      }
      track(target);
      target.on("error", () => {
        if (established) clientSocket.destroy();
        else sendHttpError(clientSocket, 502, "Bad Gateway", "could not connect\n");
      });
      clientSocket.on("error", () => target.destroy());
    } catch {
      sendHttpError(clientSocket, 500, "Internal Server Error", "proxy request failed\n");
    }
  });
  httpServer.on("clientError", (_err, socket) => {
    socket?.destroy();
  });

  const handleSocks = (client: Socket): void => {
    let state: "greeting" | "request" | "tunnel" = "greeting";
    let buffer = Buffer.alloc(0);
    const fail = (): void => {
      if (!client.destroyed) {
        try {
          client.end(SOCKS_FAILURE);
        } catch {
          client.destroy();
        }
      }
    };
    const onData = (chunk: Buffer): void => {
      if (state === "tunnel") return;
      try {
        buffer = Buffer.concat([buffer, chunk]);
        for (;;) {
          if (state === "greeting") {
            if (buffer.length < 2) return;
            const count = buffer[1]!;
            if (buffer.length < 2 + count) return;
            const methods = buffer.subarray(2, 2 + count);
            buffer = buffer.subarray(2 + count);
            if (!methods.includes(0)) {
              client.end(Buffer.from([5, 0xff]));
              return;
            }
            client.write(Buffer.from([5, 0]));
            state = "request";
            continue;
          }
          if (buffer.length < 4) return;
          const ver = buffer[0]!;
          const cmd = buffer[1]!;
          const atyp = buffer[3]!;
          let host = "";
          let port = 0;
          let need = 0;
          if (atyp === 1) {
            need = 4 + 4 + 2;
            if (buffer.length < need) return;
            host = [...buffer.subarray(4, 8)].join(".");
            port = buffer.readUInt16BE(8);
          } else if (atyp === 3) {
            if (buffer.length < 5) return;
            const length = buffer[4]!;
            need = 5 + length + 2;
            if (buffer.length < need) return;
            host = buffer.subarray(5, 5 + length).toString("utf8");
            port = buffer.readUInt16BE(5 + length);
          } else if (atyp === 4) {
            need = 4 + 16 + 2;
            if (buffer.length < need) return;
            host = ipv6FromBytes(buffer.subarray(4, 20));
            port = buffer.readUInt16BE(20);
          } else {
            fail();
            return;
          }
          const rest = buffer.subarray(need);
          buffer = Buffer.alloc(0);
          if (ver !== 5 || cmd !== 1 || host === "" || port <= 0) {
            fail();
            return;
          }
          state = "tunnel";
          client.removeListener("data", onData);
          let established = false;
          let target: Socket;
          try {
            target = netConnect({ host, port }, () => {
              if (client.destroyed) {
                target.destroy();
                return;
              }
              established = true;
              client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
              if (rest.length > 0) target.write(rest);
              target.pipe(client);
              client.pipe(target);
            });
          } catch {
            fail();
            return;
          }
          track(target);
          target.on("error", () => {
            if (established) client.destroy();
            else fail();
          });
          client.on("error", () => target.destroy());
          return;
        }
      } catch {
        if (state === "tunnel") client.destroy();
        else fail();
      }
    };
    client.on("data", onData);
  };

  const mux = createNetServer((client) => {
    track(client);
    client.once("readable", () => {
      try {
        const peek = client.read(1);
        if (!peek || peek.length === 0) {
          client.destroy();
          return;
        }
        client.unshift(peek);
        if (peek[0] === 0x05) handleSocks(client);
        else httpServer.emit("connection", client);
      } catch {
        client.destroy();
      }
    });
  });

  return new Promise<AllowAllProxy>((resolve, reject) => {
    mux.once("error", reject);
    mux.listen(0, "127.0.0.1", () => {
      mux.removeListener("error", reject);
      const address = mux.address();
      if (!address || typeof address === "string") {
        reject(new Error("could not read the allow-all proxy's port"));
        return;
      }
      mux.unref();
      let closed = false;
      resolve({
        port: address.port,
        async close() {
          if (closed) return;
          closed = true;
          for (const socket of sockets) socket.destroy();
          sockets.clear();
          httpServer.closeAllConnections?.();
          await new Promise<void>((done) => mux.close(() => done()));
        },
      });
    });
  });
}
