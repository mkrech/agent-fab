// Atomic writes for the board's state files: a crash while saving must not leave a half-written run
// or autopilot pass behind.

import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Write `data` to `file` by way of a temporary file in the same directory and rename it into place,
 * so readers see either the old file or the new one, never half of it. The temporary file ends in
 * `.tmp`, not `.json`, so a leftover one from a crash is never read as a run or a pass.
 */
export function writeFileAtomic(file: string, data: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, file);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // best effort: the original error matters
    }
    throw err;
  }
}
