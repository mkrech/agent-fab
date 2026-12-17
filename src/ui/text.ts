// The parts of a git diff, without OpenTUI.

export interface FileDiff {
  path: string;
  added: number;
  removed: number;
  patch: string;
  /** Has lines to show (not so for a binary file, a pure rename or a mode change) */
  hunks: boolean;
}

/** Split what `git diff --stat --patch` printed into its files; the part before the first is the stat */
export function splitDiff(diff: string): { head: string; files: FileDiff[] } {
  const [head = "", ...parts] = diff.split(/^(?=diff --git )/m);
  const first = head.startsWith("diff --git ");
  const patches = first ? [head, ...parts] : parts;
  return {
    head: first ? "" : head.trimEnd(),
    files: patches.map((patch) => {
      const at = patch.search(/^@@ /m);
      const top = at < 0 ? patch : patch.slice(0, at);
      const body = at < 0 ? [] : patch.slice(at).split("\n");
      const name = /^\+\+\+ "?b\/(.+?)"?$/m.exec(top)?.[1] ?? /^--- "?a\/(.+?)"?$/m.exec(top)?.[1] ?? /^diff --git "?a\/.+? "?b\/(.+?)"?$/m.exec(top)?.[1] ?? "?";
      return {
        path: name.trimEnd(),
        added: body.filter((l) => l.startsWith("+")).length,
        removed: body.filter((l) => l.startsWith("-")).length,
        patch,
        hunks: at >= 0,
      };
    }),
  };
}
