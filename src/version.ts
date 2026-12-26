// The version of this package: its number from package.json and the commit it was built from.
// Sources (../package.json) read the commit of their checkout; a build in dist/ (../../package.json)
// reads what scripts/build-version.ts wrote next to this file (version-build.json). Without git or
// outside a checkout there is no commit, and a release built from the tag v<version> has none either.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface VersionInfo {
  /** Version number from package.json, e.g. "0.19.1" */
  version?: string;
  /** Short commit hash, with "+" when tracked files had changes; absent for a release or without git */
  commit?: string;
  /** Runs from the sources (a checkout), not from a built package */
  sources?: boolean;
}

/** The version number of the package in dir, if it is agent-fab */
export function readVersionFrom(dir: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string; version?: string };
    if (pkg.name === "agent-fab" && pkg.version) return pkg.version;
  } catch {
    // not there or not JSON
  }
  return undefined;
}

function readVersion(): string {
  for (const rel of ["../package.json", "../../package.json"]) {
    const url = new URL(rel, import.meta.url);
    if (!existsSync(url)) continue;
    const version = readVersionFrom(fileURLToPath(new URL(".", url)));
    if (version) return version;
  }
  return "unknown";
}

function runGit(dir: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return undefined; // no git, or not a checkout
  }
}

/** The checked-out commit, plus "+" when tracked files have changes; undefined without git or a checkout */
export function sourceCommit(dir: string): string | undefined {
  const head = runGit(dir, ["rev-parse", "--short=7", "HEAD"])?.trim();
  if (!head) return undefined;
  const status = runGit(dir, ["status", "--porcelain", "--untracked-files=no"]);
  return `${head}${status?.trim() ? "+" : ""}`;
}

/**
 * What a build of version from dir carries as its commit: undefined without git or outside a
 * checkout, and for the release commit (clean, tagged v<version>). Dirty tracked files add "+".
 */
export function buildCommit(dir: string, version: string): string | undefined {
  const head = runGit(dir, ["rev-parse", "--short=7", "HEAD"])?.trim();
  if (!head) return undefined;
  const status = runGit(dir, ["status", "--porcelain", "--untracked-files=no"]);
  const dirty = Boolean(status?.trim());
  if (!dirty) {
    const tags = runGit(dir, ["tag", "--points-at", "HEAD"])?.split(/\r?\n/) ?? [];
    if (tags.includes(`v${version}`)) return undefined;
  }
  return `${head}${dirty ? "+" : ""}`;
}

interface BuildMarker {
  commit?: string;
}

function readBuildMarker(): BuildMarker | undefined {
  const url = new URL("./version-build.json", import.meta.url);
  if (!existsSync(url)) return undefined;
  try {
    const data = JSON.parse(readFileSync(url, "utf8")) as { commit?: unknown };
    return typeof data.commit === "string" && data.commit ? { commit: data.commit } : {};
  } catch {
    return {};
  }
}

const marker = readBuildMarker();
const sourceDir = fileURLToPath(new URL("../", import.meta.url));

/** The version number, e.g. "0.19.1" */
export const VERSION = readVersion();
/** Short commit the package was built from (with "+" if dirty), or the checked-out commit from sources; undefined for releases and without git */
export const COMMIT: string | undefined = marker ? marker.commit : sourceCommit(sourceDir);
/** Whether this runs from the sources (a checkout), not from a built package */
export const SOURCES = marker === undefined;
/** Both together, as sent by the control socket and compared between board and daemon */
export const CURRENT: VersionInfo = { version: VERSION, ...(COMMIT ? { commit: COMMIT } : {}), ...(SOURCES ? { sources: true } : {}) };

/** "0.19.1 (af1455b)", or just "0.19.1" without a commit */
export function formatVersion(version: string | undefined, commit?: string): string {
  if (!version) return "(older)";
  return commit ? `${version} (${commit})` : version;
}

/**
 * Whether a board/command and a daemon belong together: the same version number, and, when both are
 * built packages with a commit, the same commit. Without a commit (a release or a build without
 * git), or with either side running from the sources, only the numbers count.
 */
export function versionsCompatible(local: VersionInfo, remote: VersionInfo): boolean {
  if (!local.version || !remote.version) return local.version === remote.version;
  if (local.version !== remote.version) return false;
  if (local.sources || remote.sources) return true;
  if (!local.commit || !remote.commit) return true;
  return local.commit === remote.commit;
}
