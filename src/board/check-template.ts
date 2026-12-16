// Templates for .board/check.sh, depending on the repo's detected stack.
// The workflows only call .board/check.sh; what a project checks belongs in the repo.
// Convention: the check fails if no tests are found, unless AGENT_FAB_ALLOW_NO_TESTS=1 (or PI_FAB_ALLOW_NO_TESTS=1)
// (for a repo that has no code yet).

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export type Stack = "node" | "python-uv" | "python" | "rust" | "go" | "unknown";

export function detectStack(repo: string): Stack {
  const has = (name: string) => existsSync(join(repo, name));
  if (has("package.json")) return "node";
  if (has("uv.lock")) return "python-uv";
  if (has("pyproject.toml") || has("setup.py") || has("requirements.txt") || hasTestPy(repo)) return "python";
  if (has("Cargo.toml")) return "rust";
  if (has("go.mod")) return "go";
  return "unknown";
}

function hasTestPy(repo: string): boolean {
  try {
    return readdirSync(repo).some((f) => /^test_.*\.py$/.test(f));
  } catch {
    return false;
  }
}

const HEADER = `#!/bin/sh
# Checks for agent-fab runs (runs in the run's worktree). Adapt and commit.
# Convention: fails if tests fail or no tests are found;
# with AGENT_FAB_ALLOW_NO_TESTS=1 (or PI_FAB_ALLOW_NO_TESTS=1) missing tests are allowed.
set -e
`;

export function isPython(stack: Stack): boolean {
  return stack === "python" || stack === "python-uv";
}

/** "errors": agent-fab's choice, real errors only; "project": the rules the project has set itself */
export type RuffRules = "errors" | "project";

/** A project that configures ruff decides itself what it reports: --select would overrule its rules */
export function ruffRules(repo: string): RuffRules {
  if (existsSync(join(repo, "ruff.toml")) || existsSync(join(repo, ".ruff.toml"))) return "project";
  const pyproject = join(repo, "pyproject.toml");
  return existsSync(pyproject) && /^\s*\[tool\.ruff[\].]/m.test(readFileSync(pyproject, "utf8")) ? "project" : "errors";
}

export function ruffArgs(rules: RuffRules): string[] {
  return ["check", ...(rules === "errors" ? ["--select", "E9,F"] : []), "."];
}

export function ruffCommand(stack: Stack, rules: RuffRules): string {
  return `${stack === "python-uv" ? "uv run " : ""}ruff ${ruffArgs(rules).join(" ")}`;
}

function ruffLines(stack: Stack, rules: RuffRules | undefined): string {
  if (!rules) return "";
  const what = rules === "errors" ? "real errors only (syntax, unknown names, unused imports and variables), no style rules" : "with the project's own settings";
  return `# ruff: ${what}\n${ruffCommand(stack, rules)}\n`;
}

/** Shared part for Python: pytest if installed, otherwise unittest; detect an empty test set */
function python(py: string, prepare: string): string {
  return `${HEADER}${prepare}
if ${py} -c 'import pytest' 2>/dev/null; then
  set +e; ${py} -m pytest -q; rc=$?; set -e
  # pytest: exit 5 = no tests found
  if [ $rc = 5 ] && [ "\${AGENT_FAB_ALLOW_NO_TESTS:-\${PI_FAB_ALLOW_NO_TESTS:-0}}" = 1 ]; then exit 0; fi
  exit $rc
fi
dir=.
if [ -d tests ]; then dir=tests; fi
set +e; out=$(${py} -m unittest discover -s "$dir" -v 2>&1); rc=$?; set -e
printf '%s\\n' "$out"
if printf '%s\\n' "$out" | grep -q '^Ran 0 tests'; then
  if [ "\${AGENT_FAB_ALLOW_NO_TESTS:-\${PI_FAB_ALLOW_NO_TESTS:-0}}" = 1 ]; then exit 0; fi
  echo "FAIL: no tests found"
  exit 1
fi
exit $rc
`;
}

/** `ruff`: the checks of a Python project run ruff before the tests, with these rules */
export function checkTemplate(stack: Stack, options: { ruff?: RuffRules } = {}): string {
  switch (stack) {
    case "node":
      // node --test ends green without any test file; count that as "no tests found" like
      // pytest does (TAP "# tests 0" when not on a terminal, spec "ℹ tests 0" otherwise).
      // Jest and Vitest fail without tests already.
      return `${HEADER}# node --test without test files is green: detect "0 tests" in the TAP or spec summary
# (other reporters, e.g. dot or junit: adapt the pattern; Jest/Vitest fail without tests anyway)
set +e; out=$(npm test 2>&1); rc=$?; set -e
printf '%s\\n' "$out"
# colours (FORCE_COLOR, e.g. under node --test in a terminal) would hide the summary from grep
esc=$(printf '\\033')
if printf '%s\\n' "$out" | sed "s/$esc\\[[0-9;]*m//g" | grep -Eq '^(# tests 0|ℹ tests 0)$'; then
  if [ "\${AGENT_FAB_ALLOW_NO_TESTS:-\${PI_FAB_ALLOW_NO_TESTS:-0}}" = 1 ]; then exit 0; fi
  echo "FAIL: no tests found"
  exit 1
fi
exit $rc
`;
    case "python-uv":
      return python("uv run python", `uv sync --locked\n${ruffLines(stack, options.ruff)}`);
    case "python":
      return python("python3", ruffLines(stack, options.ruff));
    case "rust":
      return `${HEADER}cargo build --all-targets
cargo test
`;
    case "go":
      return `${HEADER}go vet ./...
go test ./...
`;
    case "unknown":
      return `${HEADER}echo "FAIL: no stack detected: adapt .board/check.sh (build, lint, tests)"
exit 1
`;
  }
}
