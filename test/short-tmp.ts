// Where tests make the directories that hold a control socket. A Unix socket's path may have at most
// 103 bytes on macOS, where tmpdir() alone takes about 55 after realpath (/private/var/folders/…/T/):
// there /tmp, elsewhere tmpdir().

import { tmpdir } from "node:os";

export const SHORT_TMP = process.platform === "darwin" ? "/tmp" : tmpdir();
