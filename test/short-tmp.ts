// Where tests make their temporary folders, since some hold a control socket. A Unix socket's path may have at most
// 103 bytes on macOS. There tmpdir() is often too long (about 55 after realpath), unless a sandbox
// sets TMPDIR to its short private temporary directory: use tmpdir() when a test's folder and its
// socket fit, otherwise /tmp on macOS.

import { tmpdir } from "node:os";

/** Bytes reserved below SHORT_TMP for a test's mkdtemp folder and the socket file in it */
const SOCKET_ROOM = 60;
const MAX_UNIX_SOCKET_BYTES = 103;

/** The base for test folders: temp when short enough, otherwise /tmp on macOS */
export function shortTmp(temp: string = tmpdir(), platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin" && Buffer.byteLength(temp) > MAX_UNIX_SOCKET_BYTES - SOCKET_ROOM) return "/tmp";
  return temp;
}

export const SHORT_TMP = shortTmp();
