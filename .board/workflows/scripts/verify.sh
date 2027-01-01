# Takes in what is new on the base branch, then runs all checks of the repo (.board/check.sh).
base="$AGENT_FAB_BASE_BRANCH"
if ! git merge --no-edit --no-stat "$base" 2>&1; then
  files=$(git diff --name-only --diff-filter=U)
  # leave no half-done merge behind: the run commits whatever is in the worktree after this stage
  git merge --abort 2>/dev/null
  echo "FAIL: merging $base did not work. Files with conflicts: ${files:-none}"
  exit 1
fi
sh .board/check.sh 2>&1
