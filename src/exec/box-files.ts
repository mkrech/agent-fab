// Writes the current files of a run's box into a new folder of the host, without .git and without what
// git ignores. The box is not trusted: every path and link is checked here, and nothing that comes out
// is run. Committed and uncommitted files are both taken from the working tree; what is ignored or
// deleted there is not.

import { closeSync, lstatSync, mkdirSync, openSync, symlinkSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { SANDBOX_GIT } from "./git-run.ts";
import { removeNoFollow } from "./private-fs.ts";
import { sandboxGitConfig } from "./sandbox-env.ts";
import type { Sandbox } from "./sandbox.ts";

/** Longest path and link target, in bytes */
const MAX_NAME = 64 * 1024;
/** The most that comes out of a box in one go: a run could fill the disk of the host with sparse files */
const MAX_EXPORT = 16 * 1024 ** 3;

const LIST_FILES = ["git", ...SANDBOX_GIT, "--no-optional-locks", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"];

/**
 * In the box: sends each file git lists as a type and its path, a text being its length and its bytes.
 * F (file): a byte for executable, then its content in chunks, ended by an empty one, because the agent
 * may write to it meanwhile. L (link): its target. S: what cannot be sent, e.g. a git repo in the folder.
 */
const SEND_FILES = String.raw`import os, stat, struct, subprocess, sys
listed = subprocess.run(sys.argv[1:], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE)
if listed.returncode != 0:
    sys.exit(listed.returncode)
out = sys.stdout.buffer
def text(data):
    out.write(struct.pack(">I", len(data)) + data)
def start(kind, path):
    out.write(kind)
    text(path)
root = os.path.realpath(os.fsencode(os.getcwd()))
real = {}
for path in listed.stdout.split(b"\0"):
    if not path:
        continue
    full = os.path.join(root, path)
    parent = os.path.dirname(full.rstrip(b"/"))
    if parent not in real:
        real[parent] = os.path.realpath(parent) == parent
    if not real[parent]:
        continue # deleted for git, too: a link took the place of its folder
    try:
        mode = os.lstat(full).st_mode
        if stat.S_ISLNK(mode):
            target = os.readlink(full)
            start(b"L", path)
            text(target)
            continue
        if not stat.S_ISREG(mode):
            start(b"S", path)
            continue
        file = os.fdopen(os.open(full, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb")
    except FileNotFoundError:
        continue
    except OSError:
        start(b"S", path)
        continue
    with file:
        start(b"F", path)
        info = os.fstat(file.fileno())
        out.write(b"\1" if info.st_mode & stat.S_IXUSR else b"\0")
        left = info.st_size
        while left > 0:
            chunk = file.read(min(1024 * 1024, left))
            if not chunk:
                break
            text(chunk)
            left -= len(chunk)
        text(b"")
`;

/** Reads bytes from a stream in order, without holding a whole file in memory */
class ByteReader {
  private readonly iterator: AsyncIterator<Buffer | string>;
  private readonly limit: number;
  private rest: Buffer = Buffer.alloc(0);
  private total = 0;

  constructor(source: NodeJS.ReadableStream, limit: number) {
    this.iterator = source[Symbol.asyncIterator]();
    this.limit = limit;
  }

  /** The next bytes, at most `max`; undefined at the end */
  async some(max: number): Promise<Buffer | undefined> {
    while (this.rest.length === 0) {
      const next = await this.iterator.next();
      if (next.done) return undefined;
      this.rest = typeof next.value === "string" ? Buffer.from(next.value) : next.value;
      this.total += this.rest.length;
      if (this.total > this.limit) throw new Error(`the files in the box are larger than ${this.limit / 1024 ** 3} GB`);
    }
    const taken = this.rest.subarray(0, max);
    this.rest = this.rest.subarray(taken.length);
    return taken;
  }

  /** Passes on exactly `count` bytes, in pieces */
  async each(count: number, take: (piece: Buffer) => void): Promise<void> {
    for (let left = count; left > 0; ) {
      const piece = await this.some(left);
      if (!piece) throw new Error("the box stopped sending its files");
      take(piece);
      left -= piece.length;
    }
  }

  async bytes(count: number): Promise<Buffer> {
    const pieces: Buffer[] = [];
    await this.each(count, (piece) => pieces.push(piece));
    return Buffer.concat(pieces);
  }

  async length(): Promise<number> {
    return (await this.bytes(4)).readUInt32BE();
  }

  async name(): Promise<Buffer> {
    const length = await this.length();
    if (length > MAX_NAME) throw new Error("the box sent a file name that is too long");
    return this.bytes(length);
  }

  /** Ends the source, also when it has more to send */
  async close(): Promise<void> {
    await this.iterator.return?.();
  }
}

/** The text of a name from the box; undefined when it is not UTF-8 */
function decoded(name: Buffer): string | undefined {
  const text = name.toString("utf8");
  return Buffer.from(text).equals(name) ? text : undefined;
}

const isGitDir = (part: string) => part.toLowerCase() === ".git";

/** The parts of a path the box named; undefined when it could lead out of the new folder */
export function safeParts(path: string): string[] | undefined {
  const parts = path.split("/");
  if (path.includes("\0") || parts.some((part) => part === "" || part === "." || part === ".." || isGitDir(part))) return undefined;
  return parts;
}

/**
 * Whether a link at `parts` stays inside the exported files. `..` may only come first: after a name
 * it would start from wherever that name leads, and that can be another link.
 */
export function safeLinkTarget(parts: readonly string[], target: string): boolean {
  if (!target || target.startsWith("/") || target.includes("\0")) return false;
  const steps = target.split("/").filter((step) => step !== "" && step !== ".");
  const down = steps.findIndex((step) => step !== "..");
  const up = down === -1 ? steps.length : down;
  const names = steps.slice(up);
  return up < parts.length && !names.some((name) => name === ".." || isGitDir(name));
}

/** Throws when `root` exists (also as a link); files are written only into a new folder */
export function assertNewFolder(root: string): void {
  if (lstatSync(root, { throwIfNoEntry: false })) {
    throw new Error(`The folder ${root} already exists: agent-fab files writes into a new folder, so choose one that does not exist yet`);
  }
}

/** Runs `make`; false when something is at that path already */
function madeNew(make: () => void): boolean {
  try {
    make();
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

/** Reads what the box sends and writes the safe entries below root; returns the paths it left out */
export async function writeBoxFiles(source: NodeJS.ReadableStream, root: string, limit = MAX_EXPORT): Promise<string[]> {
  const reader = new ByteReader(source, limit);
  const leftOut: string[] = [];
  const folders = new Set<string>();
  /** Where an entry goes, its folders made; undefined when a part of its path is not a real folder */
  const placeFor = (parts: readonly string[]): string | undefined => {
    let folder = root;
    for (const part of parts.slice(0, -1)) {
      folder = join(folder, part);
      if (folders.has(folder)) continue;
      const path = folder;
      if (!madeNew(() => mkdirSync(path)) && !lstatSync(path).isDirectory()) return undefined;
      folders.add(folder);
    }
    return join(folder, parts.at(-1)!);
  };
  const writeFile = async (place: string | undefined, mode: number): Promise<boolean> => {
    let fd = -1;
    if (place !== undefined) madeNew(() => (fd = openSync(place, "wx", mode)));
    try {
      for (let length = await reader.length(); length > 0; length = await reader.length()) {
        await reader.each(length, (piece) => {
          for (let done = 0; fd >= 0 && done < piece.length; ) done += writeSync(fd, piece, done);
        });
      }
    } finally {
      if (fd >= 0) closeSync(fd);
    }
    return fd >= 0;
  };
  try {
    for (let type = await reader.some(1); type; type = await reader.some(1)) {
      const kind = type.toString("latin1");
      const name = await reader.name();
      const path = decoded(name);
      const parts = path === undefined ? undefined : safeParts(path);
      let written = false;
      if (kind === "F") {
        const executable = (await reader.bytes(1))[0] === 1;
        written = await writeFile(parts && placeFor(parts), executable ? 0o755 : 0o644);
      } else if (kind === "L") {
        const target = decoded(await reader.name());
        if (parts && target !== undefined && safeLinkTarget(parts, target)) {
          const place = placeFor(parts);
          written = place !== undefined && madeNew(() => symlinkSync(target, place));
        }
      } else if (kind !== "S") {
        throw new Error("the box sent something that is not a file");
      }
      if (!written) leftOut.push(name.toString("utf8"));
    }
  } finally {
    await reader.close();
  }
  return leftOut;
}

/** What copyFilesFromBox wrote */
export interface CopiedFiles {
  folder: string;
  /** Paths that are not in the folder: links that lead out, repos inside the repo, names that this disk cannot tell apart */
  leftOut: string[];
}

/**
 * Write the current files of `sandbox` into the new folder `folder` on the host. Throws when the
 * folder already exists, and leaves no half-written folder behind when it fails.
 */
export async function copyFilesFromBox(sandbox: Sandbox, folder: string): Promise<CopiedFiles> {
  const root = resolve(folder);
  mkdirSync(dirname(root), { recursive: true });
  if (!madeNew(() => mkdirSync(root, { mode: 0o700 }))) assertNewFolder(root);
  try {
    const proc = sandbox.spawn("python3", ["-I", "-c", SEND_FILES, ...LIST_FILES], { stdin: "none", env: sandboxGitConfig() });
    let stderr = "";
    proc.stderr.on("data", (chunk: Buffer | string) => {
      stderr = (stderr + String(chunk)).slice(-2000);
    });
    const failed = (why: string) => new Error(`The files could not leave the run's box: ${[why, stderr.trim()].filter(Boolean).join(": ")}`);
    let leftOut: string[];
    try {
      leftOut = await writeBoxFiles(proc.stdout, root);
    } catch (err) {
      await proc.stop();
      throw failed((err as Error).message);
    }
    const { code, error } = await proc.exit;
    if (code !== 0 || error) throw failed(error?.message ?? (stderr.trim() ? "" : `exit ${code}`));
    return { folder: root, leftOut };
  } catch (err) {
    removeNoFollow(root);
    throw err;
  }
}
