#!/usr/bin/env bash
# Set up a git repo for agent-fab: a new one (with a project skeleton) or an existing one.
#
#   scripts/new-repo.sh <dir> [--python | --node | --plain] [--description TEXT]
#
# New or empty directory: git init (branch main), README, .gitignore and the project file for the
# stack (pyproject.toml or package.json), first commit, then `agent-fab init` and a second commit.
# Existing repo with commits: only `agent-fab init` and a commit of .board/ (the working tree must be
# clean, nothing else is touched). Afterwards it prints how to start the board and pi.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BOARD="$HERE/bin/agent-fab.ts"
EXTENSION="$HERE/extension/agent-fab.ts"

usage() {
  sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

die() {
  echo "Error: $*" >&2
  exit 1
}

dir=""
stack=""
description=""
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help) usage 0 ;;
    --python) stack=python ;;
    --node) stack=node ;;
    --plain) stack=plain ;;
    --description)
      [ $# -ge 2 ] || die "--description needs a text"
      description="$2"
      shift
      ;;
    -*) die "unknown option $1 (see --help)" ;;
    *)
      [ -z "$dir" ] || die "only one directory, got '$dir' and '$1'"
      dir="$1"
      ;;
  esac
  shift
done
[ -n "$dir" ] || usage 2

# ---------------------------------------------------------------- Prerequisites

command -v git >/dev/null || die "git not found"
command -v node >/dev/null || die "node not found"
# the version package.json's engines asks for; it says what is missing
node --input-type=module -e 'const { pathToFileURL } = await import("node:url"); (await import(pathToFileURL(process.argv[1]).href)).checkNode();' "$HERE/bin/node-version.js" ||
  exit 1
git_version="$(git --version | sed -E 's/[^0-9]*([0-9]+)\.([0-9]+).*/\1 \2/')"
read -r git_major git_minor <<<"$git_version"
if [ "$git_major" -lt 2 ] || { [ "$git_major" -eq 2 ] && [ "$git_minor" -lt 38 ]; }; then
  die "git $git_major.$git_minor is too old, agent-fab needs >= 2.38"
fi
if [ ! -d "$HERE/node_modules/@opentui/core" ]; then
  echo "Installing agent-fab's dependencies (npm install in $HERE) …"
  (cd "$HERE" && npm install --no-fund --no-audit >/dev/null) || die "npm install in $HERE failed"
fi
command -v pi >/dev/null || echo "Note: pi not found in PATH. The board needs it for real runs (--demo works without)."

# Commit with the configured author; without one (e.g. CI) as "agent-fab", without changing the config
commit() {
  if git config user.name >/dev/null && git config user.email >/dev/null; then
    git commit -q -m "$1"
  else
    git -c user.name=agent-fab -c user.email=agent-fab@localhost commit -q -m "$1"
  fi
}

# ---------------------------------------------------------------- New or existing repo

mkdir -p "$dir"
dir="$(cd "$dir" && pwd -P)"
name="$(basename "$dir")"
cd "$dir"

existing=false
if git rev-parse --is-inside-work-tree >/dev/null 2>&1 && git rev-parse --verify -q HEAD >/dev/null; then
  existing=true
  root="$(git rev-parse --show-toplevel)"
  [ "$root" = "$dir" ] || die "$dir is inside the repo $root; pass the repo's root"
  [ -z "$(git status --porcelain)" ] || die "$dir has uncommitted changes; commit or stash them first"
  [ -z "$stack" ] || echo "Note: $dir is an existing repo, --$stack is ignored (nothing but .board/ is added)."
elif [ -n "$(ls -A "$dir" | grep -vx '.git' || true)" ]; then
  die "$dir is not empty and not a repo with commits; use an empty directory or an existing repo"
fi

if ! $existing; then
  stack="${stack:-plain}"
  [ -d .git ] || git init -q -b main

  printf '# %s\n\n%s\n' "$name" "${description:-Project run with agent-fab.}" >README.md
  case "$stack" in
    python)
      printf '__pycache__/\n*.pyc\n.venv/\n.pytest_cache/\n' >.gitignore
      cat >pyproject.toml <<EOF
[project]
name = "$name"
version = "0.0.0"
requires-python = ">=3.10"
EOF
      ;;
    node)
      printf 'node_modules/\n' >.gitignore
      cat >package.json <<EOF
{
  "name": "$name",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "scripts": { "test": "node --test" }
}
EOF
      ;;
    plain) : >.gitignore ;;
  esac
  git add -A
  commit "init"
  echo "Created repo $dir ($stack)"
fi

# ---------------------------------------------------------------- agent-fab

node "$BOARD" init "$dir" | sed 's/^/  /'
git add .board
if git diff --cached --quiet; then
  echo "Nothing new in .board/ to commit."
else
  commit "agent-fab setup"
  echo "Committed .board/ (workflows and check.sh)"
fi

cat <<EOF

Ready. Branch $(git branch --show-current), $(git rev-list --count HEAD) commit(s).

Board (one terminal or Herdr pane):
  node "$BOARD" "$dir"

pi with the board extension (another pane):
  cd "$dir" && pi -e "$EXTENSION"

On the board: n writes a ticket, s starts it.
Check .board/check.sh: it decides whether a run's checks pass (fails without tests).
EOF
