// Copies a folder of the person's settings (extensions, plugins, skills, installed packages) for a box.
// Links become what they lead to, since nothing of the host is there; what belongs to the Mac, such
// as its programs and the history of a git clone, stays out.

import { type Dirent, type Stats, constants } from "node:fs";
import { copyFile, mkdir, open, readFile, readdir, readlink, realpath, stat, symlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** A copied folder may have so many bytes */
const MAX_FOLDER_BYTES = 200 * 1024 ** 2;

/** Histories and caches */
const LEFT_OUT = /^(\.git|\.hg|\.svn|\.cache|\.DS_Store)$/i;

/** Files that by their name hold keys; an installed package has code and certificates of such names */
const KEY_FILE = /^(\.npmrc|\.netrc|\.env(\..*)?|auth\.json|credentials(\.json)?|id_(rsa|ed25519|ecdsa)|.*\.(pem|key|p12|pfx))$/i;

/** What is not in the copy, by its path in the folder */
export interface CopiedTree {
  /** Programs and packages for macOS */
  foreign: string[];
  /** Files that by their name hold keys */
  keyFiles: string[];
  unreadable: string[];
  /** Set when the folder is too large; nothing of it counts then */
  tooLarge?: true;
}

/** Is it the folder `root` or something in it? */
export const inside = (root: string, path: string) => path === root || path.startsWith(root + sep);

/** So many files are read or copied at a time: enough to be fast, and the daemon goes on meanwhile */
const AT_A_TIME = 16;

/** Does the work for each item; when one fails the others have ended before the error goes on */
export async function forEachOf<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  const rest = items.values();
  const worker = async () => {
    for (const item of rest) await work(item);
  };
  const failed = (await Promise.allSettled(Array.from({ length: AT_A_TIME }, worker))).find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}

/** The size of a file, and whether it starts like a program or library of macOS */
async function look(path: string): Promise<{ size: number; machO: boolean }> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const { bytesRead, buffer } = await file.read(Buffer.alloc(8), 0, 8, 0);
    const magic = buffer.readUInt32BE(0);
    // a universal binary starts like a Java class, whose version is far above any number of architectures
    return { size, machO: bytesRead === 8 && (magic === 0xcffaedfe || magic === 0xcefaedfe || (magic === 0xcafebabe && buffer.readUInt32BE(4) < 20)) };
  } finally {
    await file.close();
  }
}

/** An installed npm package that says it does not run on Linux */
async function isForeignPackage(dir: string): Promise<boolean> {
  if (!/[\\/]node_modules[\\/](@[^\\/]+[\\/])?[^\\/]+$/.test(dir)) return false;
  try {
    const { os } = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as { os?: unknown };
    const names = (Array.isArray(os) ? os : [os]).filter((name) => typeof name === "string");
    return names.includes("!linux") || (names.some((name) => !name.startsWith("!")) && !names.includes("linux"));
  } catch {
    return false;
  }
}

/** Copies the folder `from` to `to`, which is not there yet */
export async function copyTree(from: string, to: string, maxBytes = MAX_FOLDER_BYTES): Promise<CopiedTree> {
  const root = await realpath(from);
  const result: CopiedTree = { foreign: [], keyFiles: [], unreadable: [] };
  const files: { source: string; real: string; target: string }[] = [];
  let bytes = 0;

  /** One that the person may not read, or that has just gone, is no reason to stop */
  const orUnreadable = async (source: string, work: () => Promise<void>) => {
    try {
      await work();
    } catch (err) {
      if (!["EACCES", "EPERM", "ENOENT"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
      result.unreadable.push(relative(root, source) || ".");
    }
  };

  /** `above`: the real folders this one is in, so that a link to one of them does not go round for ever */
  const copyFolder = async (source: string, target: string, above: readonly string[]) => {
    await mkdir(target, { mode: 0o700 });
    let entries: Dirent[] = [];
    await orUnreadable(source, async () => void (entries = await readdir(source, { withFileTypes: true })));
    for (const entry of entries) {
      const from = join(source, entry.name);
      if (!LEFT_OUT.test(entry.name)) await orUnreadable(from, () => copyEntry(from, join(target, entry.name), entry, above));
    }
  };
  const copyEntry = async (source: string, target: string, entry: Dirent, above: readonly string[]) => {
    let real = source;
    let info: Dirent | Stats = entry;
    if (entry.isSymbolicLink()) {
      const link = await readlink(source);
      try {
        real = await realpath(source);
        info = await stat(real);
      } catch {
        return; // a broken link
      }
      // one that stays in the folder still leads somewhere in the copy
      if (above.length === 1 && !isAbsolute(link) && inside(root, resolve(dirname(source), link)) && inside(root, real)) return symlink(link, target);
    }
    if (info.isDirectory()) {
      if (above.includes(real)) return;
      if (await isForeignPackage(source)) return void result.foreign.push(relative(root, source));
      // outside the folder a link inside would lead out of the copy, so it is followed too
      return copyFolder(real, target, inside(root, real) && above.length === 1 ? above : [...above, real]);
    }
    if (!info.isFile()) return; // a socket or the like
    if (!source.includes(`${sep}node_modules${sep}`) && [source, real].some((path) => KEY_FILE.test(basename(path)))) result.keyFiles.push(relative(root, source));
    else files.push({ source, real, target });
  };
  await copyFolder(root, to, [root]);
  await forEachOf(files, ({ source, real, target }) =>
    orUnreadable(source, async () => {
      if (result.tooLarge) return;
      const { size, machO } = await look(real);
      if (machO) return void result.foreign.push(relative(root, source));
      bytes += size;
      if (bytes > maxBytes) result.tooLarge = true;
      else await copyFile(real, target, constants.COPYFILE_FICLONE);
    }),
  );
  for (const names of [result.foreign, result.keyFiles, result.unreadable]) names.sort();
  return result;
}
