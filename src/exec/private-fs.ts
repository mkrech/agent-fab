// Host-side file operations in a run's private directories. The run can write inside its private
// home, so the host must never follow a link the run could have left there: every part below the
// trusted home is checked with lstat, links and other non-directories are removed (the link itself,
// never its target), and removal never traverses a symlink.

import { chmodSync, lstatSync, mkdirSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join, sep } from "node:path";

/** Is this a real directory (not a link)? */
export function isRealDir(path: string): boolean {
  try {
    const st = lstatSync(path);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function failure(path: string, err: unknown): Error {
  const cause = err as NodeJS.ErrnoException;
  const error = new Error(`could not remove ${path}: ${cause.message ?? String(err)}`);
  error.cause = err;
  return error;
}

/**
 * Remove a file, link or directory without following links inside it. Directories the run made
 * read-only (as Go's module cache does) are made writable for the owner first, so removing the
 * run's private directories works after a merge or discard too.
 */
export function removeNoFollow(path: string): void {
  let st: ReturnType<typeof lstatSync> | undefined;
  try {
    st = lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw failure(path, err);
  }
  if (st.isDirectory() && !st.isSymbolicLink()) {
    try {
      // add the owner's write and search bits; removal is about to delete it anyway
      if ((st.mode & 0o700) !== 0o700) chmodSync(path, st.mode | 0o700);
    } catch (err) {
      throw failure(path, err);
    }
    let names: string[];
    try {
      names = readdirSync(path);
    } catch (err) {
      throw failure(path, err);
    }
    for (const entry of names) removeNoFollow(join(path, entry));
    try {
      rmdirSync(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw failure(path, err);
    }
  } else {
    try {
      unlinkSync(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw failure(path, err);
    }
  }
}

/**
 * Make `root`/<parts…> a real directory inside the trusted private home. If a part is a link,
 * a file or anything but a real directory, the link is removed (its target is untouched) and a
 * real directory takes its place.
 */
export function ensureRealDir(root: string, ...parts: string[]): string {
  if (!isRealDir(root)) throw new Error(`private home is not a real directory: ${root}`);
  let current = root;
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === ".." || part.includes("/") || part.includes(sep)) throw new Error(`invalid path part below the private home: ${part}`);
    current = join(current, part);
    let st: ReturnType<typeof lstatSync> | undefined;
    try {
      st = lstatSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      st = undefined;
    }
    if (st) {
      if (st.isDirectory() && !st.isSymbolicLink()) continue;
      removeNoFollow(current);
    }
    mkdirSync(current, { mode: 0o700 });
  }
  return current;
}
